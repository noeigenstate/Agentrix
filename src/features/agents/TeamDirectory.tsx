// The Agent tab in conductor mode, laid out like a chat app's member list: every member of the team (the Orchestrator first, idle members
// too), and 团队与模型 at the bottom. A card says four things:
// who (avatar and its one status mark), its name (×N for parallel work), one indicator and one line of what it does; speed, effort and service are
// in its tooltip and its window. A click opens the member's window (agentrix:member-window), or for a stuck member the stuck dialog; the hover @
// puts it in the room's composer (agentrix:room-mention). Nothing here writes to a terminal, expands a project, raises a notice or changes project.unread.
// While the right column is open it lists the team, and this tab only what that has no place for (LateNotices) and the foot; where it cannot, this tab does.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { At, ChatCircleDots, Clock, Eye, GearSix, Robot, Stop, X } from '@phosphor-icons/react';
import type { Project, ProjectTerminal, SeatsInfo } from '../../shared/types';
import { t } from '../../shared/i18n';
import { fastWord } from '../../shared/fast-mode.ts';
import { elapsedClock } from '../../shared/elapsed-clock.ts';
import { nextOf, wakeAt } from '../../shared/useNow.ts';
import { knownTime, relativeTime, relativeTimeChange } from '../../shared/time.ts';
import { memberMark, offlineWords, stuckWords } from '../../shared/member-state.ts';
import { summaryShown } from '../../shared/message-notes.ts';
import { leadWorking, resourceWords } from '../../shared/project-state.ts';
import { callModelName } from '../../shared/call-model-name';
import { agentIdForLabel } from '../../shared/agent-label.ts';
import { modelLabel, openSeats } from '../../shared/routing-command.ts';
import { roleIconOf } from '../../shared/routing-role-icons.ts';
import { brandIconOf } from './AgentBrandIcon';
import { actionText } from './action-text';
import { TeamButton, effortWord, failureText, heldStop, lateNotice, rateValue, stopLabel, stopNote, stopWorker } from './AgentCalls';
import { useLeadSwitch, useLeadWait, useMainTurn } from './MainModel';
import { agentOfModel, modelRow, runningFast } from './routing-seats.ts';
import { followSeats } from './routing-store.ts';
import {
  callSources, closeSplit, hasWaitTimer, noticeShown, projectCalls, recentChange, splitsOf, startingWord, useClock, useSplits, useUiVersion,
} from './subagent-splits.ts';
import {
  type Member, directoryMembers, isUnread, leadPresence, leadingRow, markSeen, memberIndicator, memberRequest, roomMention, seatModel, stuckChange,
  teamRoles, timeRuns, useDirectorySeats, useSeenVersion, watchedSince,
} from './team-directory.ts';
import { holdsRound, WAIT_WORDS } from '../../shared/wait-words.ts';
import { HeldWork } from '../manager-work/HeldWork';
import { canStop, leftOpenStep, openMemberWindow, openStepWord, stoppedEnd, taskKey } from './member-window.ts';
import { stuckReason, useStuckDialog } from './StuckDialog';
import './team-directory.css';

type Status = Member['status'];
type Menu = { seat: string; x: number; y: number; opener: HTMLElement | null };
const STATUS_WORDS: Record<Status, string> = { awaiting: WAIT_WORDS.permission, stuck: '卡住了', working: '干活中', resources: '等待系统资源', failed: '失败', offline: '离线', idle: '待命' };

// One card: avatar with its one status mark (a dot, or a clock while offline), the name (×N, 临时), one indicator, one line; the hover buttons and
// anything under it follow. An unread reply draws its time and line stronger instead of a second dot.
function Card({ avatar, status, unread, name, count = 0, temporary, indicator, preview, title, label, popup, onOpen, onMenu, actions, children }: {
  avatar: ReactNode; status: Status; unread?: boolean; name: string; count?: number; temporary?: boolean; indicator: ReactNode; preview: string;
  title: string; label: string; popup?: boolean; onOpen: (opener: HTMLElement) => void; onMenu?: (event: MouseEvent | KeyboardEvent) => void;
  actions?: ReactNode; children?: ReactNode;
}) {
  const menuKey = (event: KeyboardEvent) => { if (onMenu && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) onMenu(event); };
  const mark = status === 'offline' ? <Clock className="team-member-clock" size={12} weight="bold" /> : <i className="team-member-dot" />;
  return <li className={`team-member is-${status}${unread ? ' is-unread' : ''}`} title={title} onContextMenu={onMenu}>
    <button type="button" className="team-member-main" aria-label={label} aria-haspopup={popup ? 'dialog' : undefined}
      onClick={event => onOpen(event.currentTarget)} onKeyDown={menuKey}>
      <span className="team-member-avatar" aria-hidden="true">{avatar}{mark}</span>
      <span className="team-member-line">
        <b className="team-member-name">{name}</b>
        {count > 1 && <span className="team-member-count soft-tag">×{count}</span>}
        {temporary && <span className="team-member-tag soft-tag">{t('临时')}</span>}
        <span className="team-member-indicator">{indicator}</span>
      </span>
      <span className="team-member-preview">{preview}</span>
    </button>
    {actions && <span className="team-member-actions">{actions}</span>}
    {children}
  </li>;
}

// A stuck call's time stands still at its whole minutes; a running one's says in its tooltip that it is time taken.
// waits: the word of what one that waits for the owner waits with.
function indicatorOf(kind: ReturnType<typeof memberIndicator>, now: number, waits = STATUS_WORDS.awaiting) {
  if (kind.kind === 'awaiting') return <span className="team-member-badge soft-tag">{t(waits)}</span>;
  if (kind.kind === 'stuck') return <span>{t('卡了 {minutes} 分钟', { minutes: kind.at! })}</span>;
  if (kind.kind === 'elapsed') { const clock = elapsedClock(kind.at!); return <time title={t('用时 {time}', { time: clock })}>{clock}</time>; }
  return kind.kind === 'time' ? <time>{relativeTime(kind.at, now)}</time> : null;
}

// The program a seat's model runs on.
function seatFamily(info: SeatsInfo | null, seat: string | undefined) {
  const model = seat && (info?.current ?? info?.effective)?.[seat]?.model;
  return model ? modelRow(info?.catalog ?? [], model)?.family ?? agentOfModel(model) : undefined;
}

// The member's mark: the maker of the model it runs (its live call's, else its seat's), else its role's icon.
function memberAvatar(member: Member, info: SeatsInfo | null) {
  const call = (leadingRow(member) ?? member.finished)?.call;
  const family = call ? agentIdForLabel(call.agent) : seatFamily(info, member.seat);
  if (family) { const Mark = brandIconOf(family); return <Mark size={16} />; }
  const Mark = member.temporary ? Robot : roleIconOf(member.seat);
  return <Mark size={16} />;
}

// An otherwise idle member whose unread run was handed back with a step still open: its card waits in amber.
const hasOpenStep = (member: Member) => member.status === 'idle' && member.unread && leftOpenStep(member.finished?.item);

// The member's last task was stopped: nothing was handed back.
const lastStopped = ({ finished }: Member) => !!finished?.item.failure && stoppedEnd(finished.item.failure);

function memberPreview(member: Member, info: SeatsInfo | null, now: number) {
  const row = leadingRow(member), finished = member.finished?.item, failure = row?.item.failure;
  // The reason alone, never cut (it wraps): the owner decides from it. Its minutes are at the right. The task it is stuck on is in the tooltip and the dialog.
  if (member.status === 'stuck' && member.stuck) return stuckReason(member.stuck.stuck, now);
  if (row && failure) return [failureText(failure), row.item.title].join(' · ');
  if (row?.item.waitingFor) return `${resourceWords(row.item.waitingFor, t)} · ${row.item.title}`;
  if (row) return row.item.state === 'starting' ? `${t(startingWord(row.item))} · ${row.item.title}` : row.item.title;
  if (member.unread && finished && leftOpenStep(finished)) return `${openStepWord(t)} · ${finished.title}`;
  if (member.unread && finished?.failure && lastStopped(member)) return [failureText(finished.failure), finished.title].join(' · ');
  if (member.unread && finished) return t('已交回：{title}', { title: finished.title });
  if (member.status === 'offline' && member.presence) return offlineWords(member.presence, t);
  const model = seatModel(info, member.seat) ?? (member.finished && callModelName(member.finished.call));
  return model ? t('待命 · {model}', { model }) : t('待命');
}

// Speed, effort, mode and service: off the card's face, in its tooltip.
function memberTitle(member: Member, info: SeatsInfo | null, labels: boolean) {
  const row = leadingRow(member) ?? member.finished, seat = (info?.current ?? info?.effective)?.[member.seat];
  const how = row ? [callModelName(row.call), effortWord(row.call.effort), row.call.fast != null && fastWord(row.call.fast, t, t('普通')), row.call.provider]
    : seat ? [modelLabel(info?.catalog ?? [], seat.model), effortWord(seat.effort), fastWord(info ? runningFast(info, seat) : seat.fast, t), seat.ultracode && 'Ultracode'] : [];
  const rate = rateValue(row?.call.rate);
  const terminals = labels ? [...new Set([...member.active, ...member.failed ?? []].map(entry => entry.title ?? t('终端 {number}', { number: entry.number })))].join(t('、')) : '';
  return [member.name, how.filter(Boolean).join(' · '), rate != null && `${rate} token/s`, hasOpenStep(member) ? openStepWord(t) : t(STATUS_WORDS[member.status]), stuckTask(member), terminals]
    .filter(Boolean).join('\n');
}

// "卡在：task" for a stuck member, the part of its line the card leaves to the tooltip and its label.
const stuckTask = (member: Member) => member.status === 'stuck' && member.stuck ? t('卡在：{title}', { title: member.stuck.row.item.title }) : null;

type Actions = {
  mention: (member: Member, action: 'add' | 'toggle') => void; menu: (member: Member, event: MouseEvent | KeyboardEvent) => void;
  stuck: (member: Member, opener: HTMLElement) => void;
};

// The hover @: marks the member in the room's composer, or takes its mark away.
function MentionButton({ member, act }: { member: Member; act: Actions }) {
  const label = t('在群聊里 @ {name}', { name: member.name });
  return <button type="button" className="icon-button" aria-label={label} title={label} onClick={() => act.mention(member, 'toggle')}><At size={16} /></button>;
}

// A team member's card: a click opens its window (what it is doing now, its failed task with the reason, the last task it handed back, or that it
// has nothing to do and its model), or the stuck dialog while a run of it is stuck; the hover @ marks it in the composer.
// Parallel work reads ×N on the card and is listed in the window.
function MemberCard({ member, info, now, labels, act, projectId }: {
  member: Member; info: SeatsInfo | null; now: number; labels: boolean; act: Actions; projectId: string;
}) {
  const open = hasOpenStep(member);
  const onOpen = (trigger: HTMLElement) => {
    const request = memberRequest(projectId, member, trigger);
    markSeen(projectId, member);
    if (member.status === 'stuck') act.stuck(member, trigger); else openMemberWindow(request);
  };
  const preview = memberPreview(member, info, now);
  // The label has no indicator, so a stuck member's reason keeps its minutes there.
  const said = member.status === 'stuck' && member.stuck ? stuckWords(member.stuck.stuck, now, t) : preview;
  // The line of a held member says the wait itself, and why; that of an open step says it was handed back.
  const word = member.status !== 'resources' && !open && t(STATUS_WORDS[member.status]);
  return <Card avatar={memberAvatar(member, info)} status={open ? 'awaiting' : member.status} unread={member.unread} name={member.name} count={member.active.length} temporary={member.temporary}
    indicator={indicatorOf(memberIndicator(member, now), now)} preview={preview} title={memberTitle(member, info, labels)}
    label={[member.name, member.temporary && t('临时'), word, member.unread && !lastStopped(member) && t('有新回复'), said, stuckTask(member)].filter(Boolean).join(t('，'))}
    popup onOpen={onOpen} onMenu={event => act.menu(member, event)} actions={!member.temporary && <MentionButton member={member} act={act} />}>
    {member.active.filter(row => noticeShown(row.terminalId, row.item, now)).map(row =>
      <div key={row.item.id} className="team-member-notice">{lateNotice(row.terminalId, row.item.id, now, row.item.title)}</div>)}
    {member.active.filter(row => row.item.waitingFor).map(row =>
      <div key={row.item.id} className="team-member-notice">{heldStop(row.terminalId, row.item.id, row.item.title, member.active.length > 1)}</div>)}
    {member.active.filter(row => canStop(row) && !row.item.waitingFor && !noticeShown(row.terminalId, row.item, now)).map(row => {
      const note = stopNote(row.terminalId, row.item.id);
      return note && <p key={row.item.id} className="team-member-notice">{note}</p>;
    })}
  </Card>;
}

// The Orchestrator's card, always first: the only part of the tab that follows the terminal's screen, so a frame redraws it alone. Once the team's
// lead seat is known it has the menu, like any member, and the hover @ while there is a member to address beside it (alone: main lists nobody).
// asker: another lead terminal that waits for the owner while this one does not; the card then says that wait, and whose it is.
// Its mark follows the members' one rule: a round in progress first, then main's presence of the lead (offline: the clock and why).
function LeadCard({ terminal, asker, info, now, onOpen, seat, alone, act }: {
  terminal: ProjectTerminal | undefined; asker: ProjectTerminal | undefined; info: SeatsInfo | null; now: number; onOpen: (opener: HTMLElement) => void; seat: Member | null;
  alone: boolean; act: Actions;
}) {
  const turn = useMainTurn(asker ?? terminal), presence = leadPresence(info), switching = useLeadSwitch(terminal, info), waits = useLeadWait(asker ?? terminal);
  const usage = terminal?.agentUsage, settings = terminal?.agentSettings, model = usage?.model || settings?.model || null;
  // Named as every member's model is: its catalog label.
  const name = model ? modelLabel(info?.catalog ?? [], model) : null;
  const mark = memberMark({ awaiting: !!turn?.cli.waiting, working: turn?.activity === 'working', presence });
  const status: Status = mark === 'online' ? 'idle' : mark;
  const queued = turn?.prompts.filter(prompt => prompt.state !== 'working').length ?? 0;
  const doing = turn?.working ? t('处理中：{summary}', { summary: summaryShown(turn.working.summary, t) }) : turn?.background ? turn.summary
    : terminal?.action && !terminal.action.done ? actionText(terminal.action) : t('正在处理');
  const asked = [asker?.title, turn?.cli.message || t(waits)].filter(Boolean).join(' · ');
  const preview = status === 'offline' && presence ? offlineWords(presence, t) : !turn ? t('未启动') : status === 'awaiting' ? asked
    : status === 'working' ? doing + (queued ? t('（另有 {count} 条排队）', { count: queued }) : '') : name ? t('待命 · {model}', { model: name }) : t('待命');
  const since = knownTime(turn?.working?.at), ended = leadEndedAt(terminal);
  const indicator = status === 'awaiting' ? { kind: 'awaiting' as const } : status === 'working' && since ? { kind: 'elapsed' as const, at: now - since }
    : status !== 'working' && ended ? { kind: 'time' as const, at: ended } : { kind: 'none' as const };
  const rate = rateValue(usage?.rate);
  // What it runs now, then what it is on its way to: the tooltip keeps the two apart as the card's face does.
  const title = [t('总指挥'), [name, effortWord(settings?.effort), settings?.fast != null && fastWord(settings.fast, t, t('普通')), settings?.ultracode && 'Ultracode', usage?.provider]
    .filter(Boolean).join(' · '), rate != null && `${rate} token/s`, switching, t('点击回到项目群聊')].filter(Boolean).join('\n');
  // One that never started has no program yet: its configured model's, and its role's mark until the team is read.
  const family = terminal?.agent ?? seatFamily(info, info?.lead), Mark = family ? brandIconOf(family) : roleIconOf('orchestrator');
  return <Card avatar={<Mark size={16} />} status={status} name={t('总指挥')} indicator={indicatorOf(indicator, now, waits)} preview={preview} title={title}
    label={[t('总指挥'), t(status === 'awaiting' ? waits : STATUS_WORDS[status]), turn?.cli.waiting && !turn.cli.message && !asker ? null : preview, switching]
      .filter(Boolean).join(t('，'))} onOpen={onOpen}
    onMenu={seat ? event => act.menu(seat, event) : undefined} actions={seat && !alone && <MentionButton member={seat} act={act} />}>
    {switching && <p className="team-member-notice" role="status">{switching}</p>}
  </Card>;
}

// Whether a lead's conversation waits for the owner, as its card tells it (useMainTurn). The owner's own split shell is no lead.
const waitsForOwner = (terminal: ProjectTerminal) => !terminal.ownerShell && terminal.cliActive
  && (holdsRound(terminal) || !!terminal.awaitingDecision && !leadWorking(terminal));

// When the Orchestrator's last round ended, when main knows it: its round's time, else the last completion; a missing one is no time.
const leadEndedAt = (terminal: ProjectTerminal | undefined) => knownTime(terminal?.mainTurn?.updatedAt) ?? knownTime(terminal?.lastCompletedAt);

type Box = { width: number; height: number };
// Where a menu of this size opens for a point: 8px inside the window, and above the point when the room below it is too short.
export const menuSpot = (point: { x: number; y: number }, size: Box, view: Box) => ({
  x: Math.max(8, Math.min(point.x, view.width - size.width - 8)),
  y: point.y + size.height <= view.height - 8 ? point.y : Math.max(8, point.y - size.height),
});

// The menu's 停止, asked in its place: the question stands where the item was, so a second press by mistake stops nothing, and 取消 has the focus.
function StopAsk({ title, onStop, onCancel }: { title: string; onStop: () => void; onCancel: () => void }) {
  const question = t('停止这个任务？');
  return <div role="group" aria-label={question}>
    <p className="team-menu-ask" title={title}>{question}</p>
    <button type="button" role="menuitem" aria-label={stopLabel(title)} onClick={onStop}><Stop size={16} weight="fill" />{t('停止')}</button>
    <button type="button" role="menuitem" data-stop-focus onClick={onCancel}><X size={16} />{t('取消')}</button>
  </div>;
}

// The right-click (or Shift+F10) menu of a card: @ it in the room, see what it is doing (its window; the Orchestrator's work is the room
// itself), configure its model, stop its one task (asked once in the menu; with several, its window shows which).
function MemberMenu({ menu, member, lead, alone, onClose, act, projectId, terminalId }: {
  menu: Menu; member: Member | undefined; lead: boolean; alone: boolean; onClose: (refocus: boolean) => void; act: Actions; projectId: string; terminalId?: string;
}) {
  const box = useRef<HTMLDivElement>(null), close = useRef(onClose), [spot, setSpot] = useState({ x: menu.x, y: menu.y }), [asked, ask] = useState<string | null>(null);
  close.current = onClose;
  // Measured before it is painted, so a card near the window's bottom or right edge never shows a menu cut by it.
  useLayoutEffect(() => {
    const node = box.current;
    if (node) setSpot(menuSpot(menu, { width: node.offsetWidth, height: node.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }));
  }, [menu.x, menu.y, asked]);
  useEffect(() => {
    box.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    const away = (event: Event) => { if (!box.current?.contains(event.target as Node)) close.current(false); };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, []);
  useEffect(() => { if (asked) box.current?.querySelector<HTMLButtonElement>('[data-stop-focus]')?.focus(); }, [asked]);
  if (!member) return null;
  const running = member.active.filter(canStop), one = running.length === 1 ? running[0] : null;
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = [...box.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []], at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'Escape' || event.key === 'Tab') { event.preventDefault(); onClose(true); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); items[(at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus(); }
  };
  const pick = (action: () => void) => () => { onClose(false); action(); };
  return <div ref={box} className="dropdown team-menu" role="menu" aria-label={member.name} style={{ left: spot.x, top: spot.y }} onKeyDown={keys}>
    <button type="button" role="menuitem" disabled={member.temporary || lead && alone} onClick={pick(() => act.mention(member, 'add'))}><At size={16} />{t('在群聊里 @ 它')}</button>
    <button type="button" role="menuitem" disabled={lead} aria-haspopup="dialog"
      onClick={pick(() => { const request = memberRequest(projectId, member, menu.opener); markSeen(projectId, member); openMemberWindow(request); })}><Eye size={16} />{t('看它在做什么')}</button>
    <button type="button" role="menuitem" onClick={pick(() => openSeats({ projectId, terminalId, seat: member.seat }))}><GearSix size={16} />{t('配置它的模型')}</button>
    {one && asked === taskKey(one) ? <StopAsk title={one.item.title} onCancel={() => onClose(true)} onStop={() => { onClose(true); void stopWorker(one.terminalId, one.item.id); }} />
      : running.length > 0 && <button type="button" role="menuitem" aria-haspopup={one ? undefined : 'dialog'}
        onClick={one ? () => ask(taskKey(one)) : pick(() => openMemberWindow({ projectId, seat: member.seat, trigger: menu.opener }))}><Stop size={16} weight="fill" />{t('停止')}</button>}
  </div>;
}

const lateRows = ({ active }: Member, now: number) => active.filter(row => noticeShown(row.terminalId, row.item, now));

// The tab with nothing in it, nor work that waits to go on. A question stands over the tab, not in it, and takes this away (team-directory.css).
const NothingAsked = () => <div className="team-directory-empty"><ChatCircleDots size={20} aria-hidden="true" />
  <p>{t('暂无待回答的问题')}</p><small>{t('有新问题时会显示在这里')}</small></div>;

// What the right column has no place for: the 15-second notice of a start not confirmed, naming its member, as no card stands over it.
function LateNotices({ members, now }: { members: readonly Member[]; now: number }) {
  return members.flatMap(member => lateRows(member, now).map(row =>
    <div key={taskKey(row)} className="team-member-notice">{lateNotice(row.terminalId, row.item.id, now, `${member.name} · ${row.item.title}`)}</div>));
}

// Whether the right column, while it is open, has no team to list, only the line that it cannot be read: as there (TeamColumn.tsx, useTeam), a read that fails
// keeps the team of the same conversation, and opened anew it has none yet.
function useTeamUnreadable(projectId: string, terminalId: string | null, open: boolean) {
  const [unreadable, setUnreadable] = useState(false), read = useRef<string | null>(null);
  useEffect(() => {
    if (!open) { read.current = null; setUnreadable(false); return; }
    return followSeats(projectId, terminalId, (next, ok) => {
      if (ok && next) read.current = terminalId; else if (read.current !== terminalId) read.current = null;
      setUnreadable(read.current === null);
    });
  }, [projectId, terminalId, open]);
  return unreadable;
}

export function TeamDirectory({ project, lead, previewOpen, columnOpen = false, onShowRoom }: {
  project: Project; lead: ProjectTerminal | undefined; previewOpen: boolean; columnOpen?: boolean; onShowRoom: () => Promise<boolean>;
}) {
  const open = useSplits(), info = useDirectorySeats(project.id, lead?.id), projectId = project.id;
  const unreadable = useTeamUnreadable(projectId, lead?.id ?? null, columnOpen), elsewhere = columnOpen && !unreadable;
  useUiVersion(); useSeenVersion(); watchedSince(projectId);
  const [menu, setMenu] = useState<Menu | null>(null);
  const sources = callSources(project.terminals);
  // A stuck call or one waiting for the owner is not working: its time stands still, so it keeps no clock ticking. Nor does a list not shown.
  const moving = !elsewhere && (!!lead?.prompts?.some(prompt => prompt.state === 'working') || sources.some(source => source.calls.some(call => call.items.some(timeRuns))));
  const live = moving || hasWaitTimer(Date.now()), clock = useClock(live), now = live ? clock : Date.now();
  const { groups, recent } = projectCalls(sources, open, now), labels = sources.length > 1;
  const finished = recent.map(entry => entry.call);
  const members = directoryMembers({ roles: teamRoles(info), active: groups.flatMap(group => group.rows), finished, t,
    unread: (seat, row) => isUnread(projectId, seat, row) }), stuck = useStuckDialog(projectId, members);
  // At rest nothing ticks: the tab draws itself again when an age it shows (刚刚, N 分钟前) moves on, a call ages out of 最近完成 or a stuck
  // member's minutes go up.
  const ages = [...recent.map(entry => entry.at), leadEndedAt(lead)].map(at => { const wait = relativeTimeChange(at, now); return wait === null ? null : now + wait; });
  const due = live ? null : nextOf(now, [recentChange(recent), ...ages, ...members.map(member => stuckChange(member, now))]), [woken, wake] = useState(0);
  useEffect(() => wakeAt(due, () => wake(count => count + 1)), [due, woken]);
  // A menu goes with the card it was opened from.
  useEffect(() => { if (elsewhere) setMenu(null); }, [elsewhere]);
  // The Orchestrator's card brings the room back: the file preview closes (asking about unsaved edits), the splits close, and the composer drops its @.
  const toRoom = async () => {
    if (!await onShowRoom()) return;
    for (const terminal of project.terminals) for (const split of splitsOf(open, terminal.id)) closeSplit(split.terminalId, split.callId);
    roomMention({ projectId, action: 'clear' });
  };
  const act: Actions = {
    mention: (member, action) => void (async () => { if (previewOpen && !await onShowRoom()) return; roomMention({ projectId, action, seat: member.seat }); })(),
    menu: (member, event) => {
      event.preventDefault();
      const target = event.currentTarget as HTMLElement, box = target.getBoundingClientRect();
      const point = 'clientX' in event && event.clientX ? { x: event.clientX, y: event.clientY } : { x: box.left + 16, y: box.bottom };
      setMenu({ seat: member.seat, ...point, opener: target.querySelector('button') ?? target });
    },
    stuck: stuck.open,
  };
  // The Orchestrator as the @ and the menu know it: its seat and name, and no split of its own.
  const leadSeat: Member | null = info?.lead
    ? { seat: info.lead, name: t('总指挥'), temporary: false, status: 'idle', unread: false, active: [], finished: null, order: -1 } : null;
  const closeMenu = (refocus: boolean) => { if (refocus) menu?.opener?.focus(); setMenu(null); };
  // Once the team is known and the Orchestrator stands alone, one line says where members come from, and there is nobody to @.
  const alone = !!info && teamRoles(info).length === 0;
  const asker = lead && waitsForOwner(lead) ? undefined : project.terminals.find(terminal => terminal !== lead && waitsForOwner(terminal));
  return <div className="team-directory">
    {elsewhere ? <div className="team-directory-members is-notices"><HeldWork project={project} />
      {members.some(member => lateRows(member, now).length) ? <LateNotices members={members} now={now} /> : !project.heldWork && <NothingAsked />}</div>
      : <section className="team-directory-members" aria-labelledby={`team-members-${projectId}`}>
      <HeldWork project={project} />
      <h3 id={`team-members-${projectId}`}>{t('团队成员 ({count})', { count: members.filter(member => !member.temporary).length + 1 })}</h3>
      <ul className="team-directory-list">
        <LeadCard terminal={lead} asker={asker} info={info} now={now} onOpen={() => void toRoom()} seat={leadSeat} alone={alone} act={act} />
        {members.map(member => <MemberCard key={member.seat} member={member} info={info} now={now} labels={labels} projectId={projectId} act={act} />)}
      </ul>
      {alone && <p className="team-config-hint" data-team-hint>{t('现在只有总指挥。点「团队与模型」添加成员。')}</p>}
    </section>}
    <div className="team-directory-foot">
      <TeamButton projectId={projectId} terminalId={lead?.id} info={info} />
    </div>
    {menu && <MemberMenu menu={menu} member={menu.seat === leadSeat?.seat ? leadSeat : members.find(member => member.seat === menu.seat)}
      lead={menu.seat === leadSeat?.seat} alone={alone} onClose={closeMenu} act={act} projectId={projectId} terminalId={lead?.id} />}
    {stuck.dialog}
  </div>;
}
