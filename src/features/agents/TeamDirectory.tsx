// The Agent tab in conductor mode, laid out like a chat app's group: the project's group chat pinned at the top, every member of the team in the
// middle (the Orchestrator first, idle members too), and the folded background tasks and 团队与模型 at the bottom. A card says four things:
// who (avatar and state dot), its name (×N for parallel work), one indicator and one line of what it does; speed, effort and service are in its
// tooltip and its split. Clicks open the member's split or put an @ for it in the room's composer (agentrix:room-mention); nothing here writes to a
// terminal, expands a project, raises a notice or changes project.unread.
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { At, CaretRight, GearSix, Robot, SquareSplitHorizontal, UsersThree } from '@phosphor-icons/react';
import type { Project, ProjectTerminal, SeatsInfo } from '../../shared/types';
import { t } from '../../shared/i18n';
import { elapsedClock } from '../../shared/elapsed-clock.ts';
import { nextOf, wakeAt } from '../../shared/useNow.ts';
import { knownTime, relativeTime, relativeTimeChange } from '../../shared/time.ts';
import { modelName } from '../../shared/model-name';
import { callModelName } from '../../shared/call-model-name';
import { agentIdForLabel } from '../../shared/agent-label.ts';
import { modelLabel, openSeats } from '../../shared/routing-command.ts';
import { roleIconOf } from '../../shared/routing-role-icons.ts';
import { brandIconOf } from './AgentBrandIcon';
import { actionText } from './action-text';
import { TeamButton, backgroundItem, failureWord, lateNotice, rateValue } from './AgentCalls';
import { useMainTurn } from './MainModel';
import { agentOfModel, modelRow } from './routing-seats.ts';
import {
  callSources, closeSplit, hasWaitTimer, isSplitOpen, noticeShown, openSplit, projectCalls, recentChange,
  splitsOf, startingWord, toggleSplit, useClock, useSplits, useUiVersion,
} from './subagent-splits.ts';
import {
  type Member, directoryMembers, isUnread, latestNews, leadingRow, markSeen, memberIndicator, roomMention, seatModel, splitRow,
  teamRoles, useDirectorySeats, useSeenVersion, watchedSince,
} from './team-directory.ts';
import './team-directory.css';

type Status = Member['status'];
type Menu = { seat: string; x: number; y: number; opener: HTMLElement | null };
const STATUS_WORDS: Record<Status, string> = { awaiting: '等你确认', working: '干活中', failed: '出错需看', idle: '待命' };

// One card: avatar with its state dot, the name (×N, 临时), one indicator, one line; the hover buttons and anything under it follow.
function Card({ avatar, status, name, count = 0, temporary, indicator, preview, title, label, pressed, expanded, onOpen, onMenu, actions, children }: {
  avatar: ReactNode; status: Status; name: string; count?: number; temporary?: boolean; indicator: ReactNode; preview: string; title: string;
  label: string; pressed?: boolean; expanded?: boolean; onOpen: () => void; onMenu?: (event: MouseEvent | KeyboardEvent) => void; actions?: ReactNode; children?: ReactNode;
}) {
  const menuKey = (event: KeyboardEvent) => { if (onMenu && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) onMenu(event); };
  return <li className={`team-member is-${status}`} title={title} onContextMenu={onMenu}>
    <button type="button" className="team-member-main" aria-label={label} aria-pressed={pressed} aria-expanded={expanded} onClick={onOpen} onKeyDown={menuKey}>
      <span className="team-member-avatar" aria-hidden="true">{avatar}<i className="team-member-dot" /></span>
      <span className="team-member-line">
        <b className="team-member-name">{name}</b>
        {count > 1 && <span className="team-member-count">×{count}</span>}
        {temporary && <span className="team-member-tag">{t('临时')}</span>}
        <span className="team-member-indicator">{indicator}</span>
      </span>
      <span className="team-member-preview">{preview}</span>
    </button>
    {actions && <span className="team-member-actions">{actions}</span>}
    {children}
  </li>;
}

function indicatorOf(kind: ReturnType<typeof memberIndicator>, now: number) {
  if (kind.kind === 'awaiting') return <span className="team-member-badge">{t('等你确认')}</span>;
  if (kind.kind === 'unread') return <i className="team-member-unread" aria-hidden="true" />;
  if (kind.kind === 'elapsed') return <time>{elapsedClock(kind.at!)}</time>;
  return kind.kind === 'time' ? <time>{relativeTime(kind.at, now)}</time> : null;
}

// The member's mark: the maker of the model it runs (its live call's, else its seat's), else its role's icon.
function memberAvatar(member: Member, info: SeatsInfo | null) {
  const call = (leadingRow(member) ?? member.finished)?.call;
  const seatModelId = (info?.current ?? info?.effective)?.[member.seat]?.model;
  const family = call ? agentIdForLabel(call.agent) : seatModelId ? modelRow(info?.catalog ?? [], seatModelId)?.family ?? agentOfModel(seatModelId) : undefined;
  if (family) { const Mark = brandIconOf(family); return <Mark size={20} />; }
  const Mark = member.temporary ? Robot : roleIconOf(member.seat);
  return <Mark size={20} />;
}

// The reason main gives for a failure (a start that never confirmed says why), when it gives one.
const failureDetail = (failure: object) => { const detail = (failure as { detail?: unknown }).detail; return typeof detail === 'string' ? detail : null; };

function memberPreview(member: Member, info: SeatsInfo | null) {
  const row = leadingRow(member), finished = member.finished?.item, failure = row?.item.failure;
  if (row && failure) return [failureWord(failure), failureDetail(failure), row.item.title].filter(Boolean).join(' · ');
  if (row) return row.item.state === 'starting' ? `${t(startingWord(row.item))} · ${row.item.title}` : row.item.title;
  if (member.unread && finished) return t('已交回：{title}', { title: finished.title });
  const model = seatModel(info, member.seat) ?? (member.finished && callModelName(member.finished.call));
  return model ? t('待命 · {model}', { model }) : t('待命');
}

// Speed, effort, mode and service: off the card's face, in its tooltip.
function memberTitle(member: Member, info: SeatsInfo | null, labels: boolean) {
  const row = leadingRow(member) ?? member.finished, seat = (info?.current ?? info?.effective)?.[member.seat];
  const how = row ? [callModelName(row.call), row.call.effort, row.call.fast != null && t(row.call.fast ? '快速' : '普通'), row.call.provider]
    : seat ? [modelLabel(info?.catalog ?? [], seat.model), seat.effort, seat.fast && t('快速'), seat.ultracode && 'Ultracode'] : [];
  const rate = rateValue(row?.call.rate);
  const terminals = labels ? [...new Set(member.active.map(entry => entry.title ?? t('终端 {number}', { number: entry.number })))].join('、') : '';
  return [member.name, how.filter(Boolean).join(' · '), rate != null && `${rate} token/s`, t(STATUS_WORDS[member.status]), terminals].filter(Boolean).join('\n');
}

// A member's parallel calls, under its card: state dot, title and time, each opening its own split.
function taskList(member: Member, now: number, open: ReturnType<typeof useSplits>) {
  return <ul className="team-member-tasks" aria-label={t('{role} 的任务', { role: member.name })}>
    {member.active.map(row => {
      const { item } = row, opened = isSplitOpen(open, row.terminalId, item.id), waiting = item.awaiting === 'owner';
      const started = knownTime(item.startedAt), time = started === null ? '' : elapsedClock(Math.max(0, now - started));
      return <li key={JSON.stringify([row.terminalId, item.id])} className={waiting ? 'is-awaiting' : 'is-working'}>
        <button type="button" aria-pressed={opened} disabled={!item.viewable} title={item.title} onClick={() => toggleSplit(row.terminalId, item.id)}>
          <i className="team-member-dot" aria-hidden="true" /><span>{item.title}</span><time>{time}</time>
        </button>
      </li>;
    })}
  </ul>;
}

type Actions = { mention: (member: Member, action: 'add' | 'toggle') => void; menu: (member: Member, event: MouseEvent | KeyboardEvent) => void };

// The hover @: marks the member in the room's composer, or takes its mark away.
function MentionButton({ member, act }: { member: Member; act: Actions }) {
  const label = t('在房间里 @ {role}', { role: member.name });
  return <button type="button" className="icon-button" aria-label={label} title={label} onClick={() => act.mention(member, 'toggle')}><At size={14} /></button>;
}

// A team member's card and what a click does: parallel work unfolds its list (opening the one call that waits for the owner), a single call in
// progress or a fresh reply opens its split, and an idle member gets an @ in the composer.
function MemberCard({ member, info, now, open, labels, unfolded, onUnfold, act, projectId }: {
  member: Member; info: SeatsInfo | null; now: number; open: ReturnType<typeof useSplits>; labels: boolean;
  unfolded: boolean; onUnfold: () => void; act: Actions; projectId: string;
}) {
  const many = member.active.length > 1, split = splitRow(member), opened = !!split && isSplitOpen(open, split.terminalId, split.item.id);
  const onOpen = () => {
    markSeen(projectId, member);
    if (many) {
      const waiting = member.active.filter(row => row.item.awaiting === 'owner' && row.item.viewable);
      if (!unfolded && waiting.length === 1) openSplit(waiting[0].terminalId, waiting[0].item.id);
      onUnfold();
    } else if (split && (member.active.length || member.status !== 'idle' || member.unread)) toggleSplit(split.terminalId, split.item.id);
    else if (!member.temporary) act.mention(member, 'add');
  };
  const preview = memberPreview(member, info), word = t(STATUS_WORDS[member.status]);
  const actions = <>
    {!member.temporary && <MentionButton member={member} act={act} />}
    {split && <button type="button" className="icon-button" aria-pressed={opened} aria-label={t('打开 {role} 的工作分屏', { role: member.name })}
      title={t('打开工作分屏')} onClick={() => { markSeen(projectId, member); toggleSplit(split.terminalId, split.item.id); }}><SquareSplitHorizontal size={14} /></button>}
  </>;
  return <Card avatar={memberAvatar(member, info)} status={member.status} name={member.name} count={member.active.length} temporary={member.temporary}
    indicator={indicatorOf(memberIndicator(member, now), now)} preview={preview} title={memberTitle(member, info, labels)}
    label={[member.name, member.temporary && t('临时'), word, member.unread && t('有新回复'), preview].filter(Boolean).join('，')}
    pressed={many ? undefined : opened} expanded={many ? unfolded : undefined} onOpen={onOpen} onMenu={event => act.menu(member, event)} actions={actions}>
    {many && unfolded && taskList(member, now, open)}
    {member.active.filter(row => noticeShown(row.terminalId, row.item, now)).map(row =>
      <div key={row.item.id} className="team-member-notice">{lateNotice(row.terminalId, row.item.id, now)}</div>)}
  </Card>;
}

// The Orchestrator's card, always first: the only part of the tab that follows the terminal's screen, so a frame redraws it alone. Once the team's
// lead seat is known it has the hover @ and the menu, like any member.
function LeadCard({ terminal, now, onOpen, seat, act }: {
  terminal: ProjectTerminal | undefined; now: number; onOpen: () => void; seat: Member | null; act: Actions;
}) {
  const turn = useMainTurn(terminal);
  const usage = terminal?.agentUsage, settings = terminal?.agentSettings, model = usage?.model || settings?.model || null;
  const name = model ? modelName(model) : null;
  const status: Status = turn?.cli.waiting ? 'awaiting' : turn?.activity === 'working' ? 'working' : 'idle';
  const queued = turn?.prompts.filter(prompt => prompt.state !== 'working').length ?? 0;
  const doing = turn?.working ? t('处理中：{summary}', { summary: turn.working.summary }) : turn?.background ? turn.summary
    : terminal?.action && !terminal.action.done ? actionText(terminal.action) : t('正在处理');
  const preview = !turn ? t('未启动') : status === 'awaiting' ? turn.cli.message || t('等待你确认')
    : status === 'working' ? doing + (queued ? t('（另有 {count} 条排队）', { count: queued }) : '') : name ? t('待命 · {model}', { model: name }) : t('待命');
  const since = knownTime(turn?.working?.at), ended = leadEndedAt(terminal);
  const indicator = status === 'awaiting' ? { kind: 'awaiting' as const } : status === 'working' && since ? { kind: 'elapsed' as const, at: now - since }
    : status === 'idle' && ended ? { kind: 'time' as const, at: ended } : { kind: 'none' as const };
  const rate = rateValue(usage?.rate);
  const title = [t('总指挥'), [name, settings?.effort, settings?.fast != null && t(settings.fast ? '快速' : '普通'), settings?.ultracode && 'Ultracode', usage?.provider]
    .filter(Boolean).join(' · '), rate != null && `${rate} token/s`, t('点击回到项目群聊')].filter(Boolean).join('\n');
  const Mark = brandIconOf(terminal?.agent ?? 'claude');
  return <Card avatar={<Mark size={20} />} status={status} name={t('总指挥')} indicator={indicatorOf(indicator, now)} preview={preview} title={title}
    label={[t('总指挥'), t(STATUS_WORDS[status]), preview].join('，')} onOpen={onOpen}
    onMenu={seat ? event => act.menu(seat, event) : undefined} actions={seat && <MentionButton member={seat} act={act} />} />;
}

// When the Orchestrator's last round ended, when main knows it: its round's time, else the last completion; a missing one is no time.
const leadEndedAt = (terminal: ProjectTerminal | undefined) => knownTime(terminal?.mainTurn?.updatedAt) ?? knownTime(terminal?.lastCompletedAt);

// The group chat: the room's newest news (a question, a handback, a failure), else what the Orchestrator does.
function leadNews(terminal: ProjectTerminal | undefined) {
  const working = terminal?.prompts?.find(prompt => prompt.state === 'working');
  if (working) return { at: knownTime(working.at), text: t('总指挥处理中：{summary}', { summary: working.summary }) };
  return { at: leadEndedAt(terminal), text: t('总指挥待命') };
}

function RoomAnchor({ active, news, now, onOpen }: { active: boolean; news: { at: number | null; text: string }; now: number; onOpen: () => void }) {
  return <button type="button" className="team-room" aria-current={active ? 'page' : undefined} title={t('回到项目群聊：关闭文件预览和右侧分屏')} onClick={onOpen}>
    <span className="team-room-avatar" aria-hidden="true"><UsersThree size={20} /></span>
    <span className="team-member-line"><b className="team-member-name">{t('项目群聊')}</b>
      <span className="team-member-indicator">{news.at !== null && <time>{relativeTime(news.at, now)}</time>}</span></span>
    <span className="team-member-preview">{news.text}</span>
  </button>;
}

function Fold({ open, label, onToggle, children }: { open: boolean; label: string; onToggle: () => void; children: ReactNode }) {
  return <div className="team-fold">
    <button type="button" className="team-fold-head" aria-expanded={open} onClick={onToggle}><span>{label}</span><CaretRight size={14} aria-hidden="true" /></button>
    {open && <ul className="activity-call-rows team-fold-rows">{children}</ul>}
  </div>;
}

// The right-click (or Shift+F10) menu of a card: @ it in the room, open its split, configure its model.
function MemberMenu({ menu, member, onClose, act, projectId, terminalId }: {
  menu: Menu; member: Member | undefined; onClose: (refocus: boolean) => void; act: Actions; projectId: string; terminalId?: string;
}) {
  const box = useRef<HTMLDivElement>(null), close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    box.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    const away = (event: Event) => { if (!box.current?.contains(event.target as Node)) close.current(false); };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, []);
  if (!member) return null;
  const split = splitRow(member);
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = [...box.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []], at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'Escape' || event.key === 'Tab') { event.preventDefault(); onClose(true); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); items[(at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus(); }
  };
  const pick = (action: () => void) => () => { onClose(false); action(); };
  return <div ref={box} className="dropdown team-menu" role="menu" aria-label={member.name} style={{ left: menu.x, top: menu.y }} onKeyDown={keys}>
    <button type="button" role="menuitem" disabled={member.temporary} onClick={pick(() => act.mention(member, 'add'))}><At size={16} />{t('在房间里 @ 它')}</button>
    <button type="button" role="menuitem" disabled={!split} onClick={pick(() => { markSeen(projectId, member); if (split) openSplit(split.terminalId, split.item.id); })}>
      <SquareSplitHorizontal size={16} />{t('打开工作分屏')}</button>
    <button type="button" role="menuitem" onClick={pick(() => openSeats({ projectId, terminalId }))}><GearSix size={16} />{t('配置它的模型')}</button>
  </div>;
}

export function TeamDirectory({ project, lead, previewOpen, onShowRoom }: {
  project: Project; lead: ProjectTerminal | undefined; previewOpen: boolean; onShowRoom: () => Promise<boolean>;
}) {
  const open = useSplits(), info = useDirectorySeats(project.id, lead?.id), projectId = project.id;
  useUiVersion(); useSeenVersion(); watchedSince(projectId);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set()), [backgroundOpen, setBackgroundOpen] = useState(false), [menu, setMenu] = useState<Menu | null>(null);
  const sources = callSources(project.terminals);
  const moving = !!lead?.prompts?.some(prompt => prompt.state === 'working')
    || sources.some(source => source.background.some(task => task.state === 'running') || source.calls.some(call => call.items.some(item => item.endedAt == null)));
  const live = moving || hasWaitTimer(Date.now()), clock = useClock(live), now = live ? clock : Date.now();
  const { groups, background, recent } = projectCalls(sources, open, now), labels = sources.length > 1;
  // At rest nothing ticks: the tab draws itself again when an age it shows (刚刚, N 分钟前) moves on or a call ages out of 最近完成.
  const ages = [...recent.map(entry => entry.at), leadEndedAt(lead)].map(at => { const wait = relativeTimeChange(at, now); return wait === null ? null : now + wait; });
  const due = live ? null : nextOf(now, [recentChange(recent), ...ages]), [woken, wake] = useState(0);
  useEffect(() => wakeAt(due, () => wake(count => count + 1)), [due, woken]);
  const finished = recent.flatMap(entry => entry.call ? [entry.call] : []);
  const members = directoryMembers({ roles: teamRoles(info), active: groups.flatMap(group => group.rows), finished, t,
    unread: (seat, row) => isUnread(projectId, seat, row, open) });
  const roomActive = !previewOpen && !project.terminals.some(terminal => splitsOf(open, terminal.id).length);
  // The group chat and the Orchestrator: the file preview closes (asking about unsaved edits), the splits close, and the composer drops its @.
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
  };
  // The Orchestrator as the @ and the menu know it: its seat and name, and no split of its own.
  const leadSeat: Member | null = info?.lead
    ? { seat: info.lead, name: t('总指挥'), temporary: false, status: 'idle', unread: false, active: [], finished: null, order: -1 } : null;
  const closeMenu = (refocus: boolean) => { if (refocus) menu?.opener?.focus(); setMenu(null); };
  const unfold = (seat: string) => setUnfolded(current => { const next = new Set(current); if (!next.delete(seat)) next.add(seat); return next; });
  const news = latestNews(members, t) ?? leadNews(lead);
  return <div className="team-directory">
    <RoomAnchor active={roomActive} news={news} now={now} onOpen={() => void toRoom()} />
    <section className="team-directory-members" aria-labelledby={`team-members-${projectId}`}>
      <h3 id={`team-members-${projectId}`}>{t('团队成员 ({count})', { count: members.filter(member => !member.temporary).length + 1 })}</h3>
      <ul className="team-directory-list">
        <LeadCard terminal={lead} now={now} onOpen={() => void toRoom()} seat={leadSeat} act={act} />
        {members.map(member => <MemberCard key={member.seat} member={member} info={info} now={now} open={open} labels={labels} projectId={projectId}
          unfolded={unfolded.has(member.seat)} onUnfold={() => unfold(member.seat)} act={act} />)}
      </ul>
    </section>
    <div className="team-directory-foot">
      {background.length > 0 && <Fold open={backgroundOpen} label={t('后台任务（{count} 运行中）', { count: background.length })} onToggle={() => setBackgroundOpen(value => !value)}>
        {background.map(row => backgroundItem({ row, open, now, label: labels }))}</Fold>}
      <TeamButton projectId={projectId} terminalId={lead?.id} info={info} />
    </div>
    {menu && <MemberMenu menu={menu} member={menu.seat === leadSeat?.seat ? leadSeat : members.find(member => member.seat === menu.seat)}
      onClose={closeMenu} act={act} projectId={projectId} terminalId={lead?.id} />}
  </div>;
}
