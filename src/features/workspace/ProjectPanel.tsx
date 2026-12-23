import { memo, startTransition, useEffect, useRef, useState, type ComponentProps, type KeyboardEvent } from 'react';
import { ArrowRight, Play, Plus, DotsThree, GitBranch, X, FolderOpen, ArrowCounterClockwise, Info, Globe, ImageSquare, Microphone, UsersThree } from '@phosphor-icons/react';
import type { AgentCall, AgentsState, Project, ProjectTerminal, Result, RolePermissionsNotice, Settings } from '../../shared/types';
import { nativeTells, useNativeValue } from '../native-session/native-store.ts';
import { ProjectTerminals } from '../terminal/ProjectTerminals';
import { terminalInUse, visibleTerminals } from '../terminal/terminal-visibility.ts';
import { setActiveTerminal, useActiveTerminal } from '../terminal/active-terminal';
import { ActivityPane } from '../agents/ActivityPane';
import { SubagentChip } from '../agents/SubagentChip';
import { routingRoleName } from '../../shared/routing-command.ts';
import { brandIconOf } from '../agents/AgentBrandIcon.ts';
import { toggleDictation, useVoice } from '../voice/voice-input';
import { t } from '../../shared/i18n';
import { shortcut } from '../shortcuts/shortcuts';
import { ProjectImageDialog } from './ProjectImageDialog';
import { skipUnseenInCard } from './card-tab.ts';
import { agentShortLabel } from '../../shared/agent-label.ts';
import { decisionTerminal, revealDecision } from '../../shared/owner-mention.ts';

const api = window.agentrix;

import { IconButton } from '../../shared/IconButton';
import { relativeTime, relativeTimeChange } from '../../shared/time';


// Who keeps a working project busy, for the card's corner: the Orchestrator while any terminal is in its own round, else the roles still at work.
// A working state with neither stays the Orchestrator's: the card never declares a round finished itself.
type CallItem = AgentCall['items'][number];
export type WorkingBy = { by: 'lead' } | { by: 'roles'; items: CallItem[] };
const ROLE_AT_WORK: ReadonlySet<string> = new Set(['starting', 'preparing', 'running', 'reviewing']);
// The Orchestrator's own round as main published it.
const leadWorking = (terminal: ProjectTerminal) => terminal.cliActive && (terminal.mainTurn?.state ?? terminal.codexActivity) === 'working';
export function workingBy(terminals: readonly ProjectTerminal[]): WorkingBy {
  if (terminals.some(leadWorking)) return { by: 'lead' };
  const items = terminals.flatMap(terminal => (terminal.agentUsage?.calls ?? []).flatMap(call => call.items.filter(item => !item.hidden && ROLE_AT_WORK.has(item.state))));
  return items.length ? { by: 'roles', items } : { by: 'lead' };
}
function workingText(working: WorkingBy) {
  if (working.by === 'lead') return t('正在处理');
  // One role is named by its seat; a role without a recorded seat name, or several, are counted.
  const seat = working.items.length === 1 ? working.items[0].seatName : undefined;
  return seat ? t('{seat}处理中', { seat: routingRoleName(seat, t) }) : t('{count} 个角色处理中', { count: working.items.length });
}

function statusText(project: Project, working: WorkingBy | null) {
  // An agent's message that calls the owner (@主人) and has no answer yet comes first: it is what the project waits on.
  if (project.awaitingDecision) return t('需要你决定');
  if (working) return workingText(working);
  if (project.unread) return t('等待你查看');
  if (project.error) return t('需要检查');
  if (project.status === 'codex') return project.codexActivity === 'complete' ? t('本轮已完成') : project.codexActivity === 'interrupted'
    ? t('已中断') : t('{agent} 会话中', { agent: agentShortLabel(project.agent ?? 'codex') });
  if (project.status === 'shell') return t('终端就绪');
  if (project.status === 'starting') return project.kind === 'ssh' ? t('正在连接 SSH') : t('正在启动');
  // A session with no terminal (the API) that ended is no exited terminal.
  if (project.status === 'exited') return project.terminals.some(terminal => terminal.nativeMode) ? t('这个会话已经结束') : project.kind === 'ssh' ? t('SSH 终端已退出') : t('终端已退出');
  return t('尚未启动');
}


// How long ago the last round finished. It redraws itself, and only when its words change, while its card shows: the
// window has no clock that redraws every card for it.
export function CompletedAgo({ at, live, title }: { at: number; live: boolean; title?: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!live) return;
    const current = Date.now();
    if (relativeTime(at, current) !== relativeTime(at, now)) { setNow(current); return; }
    const wait = relativeTimeChange(at, current);
    if (wait === null) return;
    const timer = setTimeout(() => setNow(Date.now()), wait);
    return () => clearTimeout(timer);
  }, [at, live, now]);
  return <span className="panel-meta" title={title}>{t('{time}完成', { time: relativeTime(at, now) })}</span>;
}

type Box = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;
// Where the 更多 menu opens in the room it may show in: under its button, or over it where it does not fit under and more room is above; its right edge
// on the button's, or its left edge where the room ends first on the left; never nearer than 8px to an edge, and as high as that room at most (it then scrolls).
export function menuPlacement(button: Box, menu: { width: number; height: number }, room: Box, gap = 4, edge = 8) {
  const below = room.bottom - edge - gap - button.bottom, above = button.top - gap - edge - room.top;
  const up = menu.height > below && above > below, maxHeight = up ? above : below;
  const end = button.right - menu.width, start = end < room.left + edge ? button.left : end;
  const left = Math.max(room.left + edge, Math.min(start, room.right - edge - menu.width));
  return { left, top: up ? button.top - gap - Math.min(menu.height, maxHeight) : button.bottom + gap, maxHeight, up, fromLeft: left > end };
}

// The room is the window less what the grid's scroller clips (the title bar above it). Measured once as the menu opens; its own box, not the
// opening animation's scaled one.
export function placeMenu(node: HTMLDivElement | null) {
  const anchor = node?.parentElement;
  if (!node || !anchor) return;
  const button = anchor.getBoundingClientRect(), clip = node.closest('.grid-area')?.getBoundingClientRect();
  const room = { left: Math.max(clip?.left ?? 0, 0), top: Math.max(clip?.top ?? 0, 0),
    right: Math.min(clip?.right ?? Infinity, window.innerWidth), bottom: Math.min(clip?.bottom ?? Infinity, window.innerHeight) };
  const height = node.offsetHeight, place = menuPlacement(button, { width: node.offsetWidth, height }, room);
  Object.assign(node.style, { left: `${place.left - button.left}px`, top: `${place.top - button.top}px`, right: 'auto', maxHeight: `${place.maxHeight}px`,
    overflowY: height > place.maxHeight ? 'auto' : '', transformOrigin: `${place.fromLeft ? 'left' : 'right'} ${place.up ? 'bottom' : 'top'}` });
}

// The 更多 menu by keyboard, from its button or an item: up and down move between the items, and Escape closes it, back to the button and nothing else.
export function menuKeys(event: KeyboardEvent<HTMLElement>, close: () => void) {
  const anchor = event.currentTarget;
  if (event.key === 'Escape') {
    event.preventDefault(); event.stopPropagation();
    close(); anchor.querySelector('button')?.focus();
    return;
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault(); event.stopPropagation();
  const items = [...anchor.querySelectorAll<HTMLElement>('[role="menuitem"]')], at = items.indexOf(event.target as HTMLElement);
  const target = event.key === 'ArrowDown' ? at + 1 : at < 0 ? items.length - 1 : at - 1;
  items[(target + items.length) % items.length]?.focus();
}

// Built after the click that expands the card, in a render of its own: with it, the flight's first frame waited for the whole pane. The card keeps its column free.
export function ActivityPaneLater(props: ComponentProps<typeof ActivityPane>) {
  const [built, setBuilt] = useState(false);
  useEffect(() => { startTransition(() => setBuilt(true)); }, []);
  return built ? <ActivityPane {...props} /> : null;
}

function isRoundComplete(project: Project) {
  return project.cliActive && project.codexActivity === 'complete' && !project.unread && !project.error && !project.awaitingDecision;
}

export function ProjectPanel({ project, index, hidden, paused = false, focused, navTarget, navPosition, fontSize, activityOpen, installations, onFocus, onAction,
  onError, onOpenLink, onRevealProject, dragging, dropTarget, roleNotice, language, shortcuts }: {
  project: Project; index: number; hidden: boolean; focused: boolean; fontSize: number;
  // Another project is expanded: the card's conversation views stop redrawing and counting until it shows again.
  paused?: boolean;
  // Not read here: the words and key labels drawn inside follow these settings, so a card that skips its render must not skip a change of them.
  language?: Settings['language']; shortcuts?: Settings['shortcuts'];
  roleNotice?: RolePermissionsNotice & { dismiss: () => void; onShown?: () => void };
  navTarget?: number; navPosition?: string;
  // The activity pane (what the agent is doing, step by step) shows beside the terminal of an expanded project; its toggle is in the title bar.
  activityOpen: boolean;
  onFocus: (id: string) => void;
  onAction: <T>(promise: Promise<Result<T>>) => Promise<T | undefined>; onError: (message: string) => void;
  onOpenLink: (id: string, target: string) => void;
  onRevealProject: (id: string) => void;
  dragging?: boolean; dropTarget?: boolean; installations?: AgentsState | null;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [imageOpen, setImageOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLElement>(null);
  // One listener on the page for all small cards, so a Tab into this card from the one before or after it also passes over what the card hides.
  useEffect(() => {
    const node = card.current;
    if (focused || hidden || !node) return;
    return skipUnseenInCard(node);
  }, [focused, hidden]);
  const activeTerminalId = useActiveTerminal(project.id);
  const terminals = visibleTerminals(project.terminals, focused);
  const first = terminals[0];
  const currentTerminal = terminalInUse(terminals, activeTerminalId);
  const multiple = terminals.length > 1;
  // 重启当前项目 restarts the panes that run; with none there is nothing to offer.
  const restartable = project.terminals.some(terminal => terminal.status !== 'stopped');
  // A narrow window hides the pane in CSS; only its title-bar toggle hides these actions.
  const showHeaderActions = !focused || activityOpen;
  const hasTerminal = !!first?.sessionId;
  const stopped = first?.status === 'stopped' || first?.status === 'exited';
  const addTerminal = async () => {
    const id = await onAction(api.addTerminal(project.id, true));
    if (id) { setActiveTerminal(project.id, id); if (!focused) onFocus(project.id); }
  };
  const completionAge = project.lastCompletedAt === null ? Infinity : Date.now() - project.lastCompletedAt;
  const working = project.cliActive && project.codexActivity === 'working';
  const freshCompletion = !!project.unread && !working && completionAge >= 0 && completionAge < 9000;
  const roundComplete = isRoundComplete(project);
  // The fresh-completion mark lasts its first nine seconds; the card drops it on time without waiting for another render.
  const [, settle] = useState(0);
  useEffect(() => {
    if (!freshCompletion) return;
    const timer = setTimeout(() => settle(count => count + 1), 9000 - completionAge);
    return () => clearTimeout(timer);
  }, [freshCompletion, project.lastCompletedAt]);
  // A new turn starts the edge and dot together; ordinary renders keep their clock.
  const signalKey = `${working ? 'working' : 'rest'}:${project.lastCompletedAt}`;
  const decision = project.awaitingDecision ?? null;
  const badgeClass = `status-badge ${decision ? 'is-decide' : working ? 'is-working' : roundComplete ? 'is-complete' : project.unread ? 'is-review' : project.error ? 'is-error' : ''}`;
  const by = working ? workingBy(project.terminals) : null;
  const status = statusText(project, by);
  // Roles at work are not the Orchestrator's: a neutral mark stands in for its brand there.
  const Brand = by?.by === 'roles' ? UsersThree : project.cliActive && project.agent ? brandIconOf(project.agent) : null;
  const badge = <><span key={signalKey} className="status-dot" aria-hidden="true" />{Brand && <Brand size={14} aria-hidden="true" />}<span>{status}</span></>;
  // 需要你决定 is the way to the message: it expands a small card (an explicit action, as the header is), picks the pane it is in and goes to it.
  const showDecision = () => {
    if (!decision) return;
    if (!focused) onFocus(project.id);
    const terminal = decisionTerminal(project);
    if (terminal) setActiveTerminal(project.id, terminal.id);
    revealDecision(project.id, decision);
  };
  useEffect(() => {
    if (!menuOpen) return;
    if (!showHeaderActions) { setMenuOpen(false); return; }
    const dismiss = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node)) setMenuOpen(false); };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [menuOpen, showHeaderActions]);
  const action = (callback: () => void) => { setMenuOpen(false); callback(); };
  // The menu row is gone by the time the dialog closes, so the menu's button takes the focus and gets it back then.
  const openImage = () => { menu.current?.querySelector('button')?.focus({ preventScroll: true }); setImageOpen(true); };
  // A sentence a pane already tells is not said again under the card: its native view's, or why main holds no session on it, which its conversation says.
  // Only that yes or no is read from the native sessions, so their news renders the card only when it changes the answer.
  const error = project.error;
  const nativeTold = useNativeValue(all => !!error && project.terminals.some(terminal => nativeTells(all.get(terminal.id), error)));
  const told = nativeTold || project.terminals.some(terminal => !terminal.sessionId && !terminal.nativeRuntimeSessionId && !terminal.ownerShell && terminal.error === error);
  const showActivity = focused && activityOpen;
  // Only which terminal records: a draft or a state that changes as the owner talks renders no card.
  const recording = useVoice(voice => voice.recording) === currentTerminal?.id;
  return <article ref={card}
    className={`project-panel ${showActivity ? 'has-activity' : ''} ${project.unread && !working ? 'has-unread' : ''} ${freshCompletion ? 'attention-active' : ''} ${working ? 'is-working' : ''} ${roundComplete ? 'round-complete' : ''} ${focused ? 'is-focused' : ''} ${navTarget ? 'is-nav-target' : ''} ${project.error ? 'has-error' : ''} ${dragging ? 'drag-source' : ''} ${dropTarget ? 'drop-target' : ''}`}
    data-project-id={project.id} data-status={working ? 'working' : project.unread ? 'unread' : project.status}
    tabIndex={-1}
    style={{ display: hidden ? 'none' : undefined }}
  >
    <span key={signalKey} className="panel-signal" aria-hidden="true" />
    {/* Where next/previous project landed, over the card itself (the screen-reader announcement is ProjectSwitchHud). */}
    {navTarget && <div key={`hud:${navTarget}`} className="panel-nav-hud" aria-hidden="true">{project.image && <img className="project-image project-switch-image" src={project.image} alt="" draggable={false} data-audit-ignore />}<span className="project-switch-index">{String(index + 1).padStart(2, '0')}</span><b>{project.name}</b>{navPosition && <small>{navPosition}</small>}</div>}
    <header className="panel-header" title={focused ? undefined : t('进入会话，按住可拖动')} onClick={event => {
      if (!focused && event.button === 0 && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && !(event.target as Element).closest('button, [role="menu"]')) onFocus(project.id);
    }}>
      {project.image ? <><img className="project-image panel-project-image" src={project.image} alt="" draggable={false} data-audit-ignore /><span className="panel-index panel-project-image-fallback">{String(index + 1).padStart(2, '0')}</span></> : <span className="panel-index">{String(index + 1).padStart(2, '0')}</span>}
      <button className="panel-name" onClick={() => !focused && onFocus(project.id)} aria-label={focused ? undefined : t('进入 {name}', { name: project.name })} title={focused ? (project.kind === 'ssh' ? `${project.ssh?.host}:${project.path}` : project.path) : undefined}>
        <span>{project.name}</span>
        {project.branch && <small><GitBranch size={11} />{project.branch}</small>}
        {project.kind === 'ssh' && <small className="ssh-project-label"><Globe size={11} />{project.ssh?.host}</small>}
      </button>
      {!working && !!project.lastCompletedAt && <CompletedAgo at={project.lastCompletedAt} live={!hidden} title={focused ? project.path : undefined} />}
      {showHeaderActions && (decision
        ? <button type="button" className={`${badgeClass} status-button`} title={decision.excerpt || status} onClick={showDecision} aria-label={t('{name} 需要你决定', { name: project.name })}>{badge}</button>
        : !!project.unread && !focused && !working
        ? <button type="button" className={`${badgeClass} status-button`} title={status} onClick={() => onFocus(project.id)} aria-label={t('查看 {name} 的完成结果', { name: project.name })}>{badge}</button>
        : <span className={badgeClass} title={status}>{badge}</span>)}
      {/* The way into the sub-agent views where CSS hides the activity pane (a narrow window); never on a small card. */}
      {focused && currentTerminal && <SubagentChip terminal={currentTerminal} terminals={project.terminals} />}
      {!multiple && stopped && hasTerminal && <button className="text-button panel-action" aria-label={t('重新启动')} onClick={() => onAction(api.startTerminal(first.id))}><Play size={12} weight="fill" /><span>{t('重启')}</span></button>}
      {showHeaderActions && <div className="panel-menu-anchor" ref={menu} onKeyDown={menuOpen ? event => menuKeys(event, () => setMenuOpen(false)) : undefined}>
        <IconButton label={t('{name} 的更多操作', { name: project.name })} onClick={() => setMenuOpen(!menuOpen)}><DotsThree size={20} weight="bold" /></IconButton>
        {menuOpen && <div ref={placeMenu} className="dropdown panel-menu" role="menu">
          {!focused && <button role="menuitem" onClick={() => action(() => onFocus(project.id))}><ArrowRight size={16} />{t('进入会话')}</button>}
          {/* While it records, the microphone over the card shows it; choosing this again inserts what was said. */}
          {currentTerminal && <button role="menuitem" onClick={() => action(() => void toggleDictation(currentTerminal.id, currentTerminal.sessionId, onError, project.name))}><Microphone size={16} />{recording ? t('结束录音并插入') : t('语音输入')}<span className="menu-shortcut" aria-hidden="true">{shortcut('voice')}</span></button>}
          <button role="menuitem" onClick={() => action(() => void addTerminal())}><Plus size={16} />{t('新建终端并分屏')}<span className="menu-shortcut" aria-hidden="true">{shortcut('newTerminal')}</span></button>
          <button role="menuitem" onClick={() => action(() => onRevealProject(project.id))}><FolderOpen size={16} />{t('打开项目目录')}</button>
          <button role="menuitem" onClick={() => action(openImage)}><ImageSquare size={16} />{t('项目图片…')}</button>
          {restartable && <button role="menuitem" onClick={() => action(() => { onAction(api.restartProject(project.id)); })}>
            <ArrowCounterClockwise size={16} />{project.kind === 'ssh' ? t('重新连接 SSH') : t('重启当前项目')}</button>}
          <div className="menu-divider" />
          <button role="menuitem" className="danger-text" onClick={() => action(() => { onAction(api.removeProject(project.id)); })}><X size={16} />{t('移除项目')}<span className="menu-shortcut" aria-hidden="true">{shortcut('removeProject')}</span></button>
        </div>}
      </div>}
    </header>
    {imageOpen && <ProjectImageDialog project={project} index={index} onClose={() => setImageOpen(false)} />}
    <ProjectTerminals project={project} visible={!hidden} paused={paused} focused={focused} fontSize={fontSize} activeId={activeTerminalId}
      setActiveId={id => setActiveTerminal(project.id, id)} onExpand={() => onFocus(project.id)} onAction={onAction}
      onError={onError} onOpenLink={onOpenLink} roleNotice={roleNotice} language={language} shortcuts={shortcuts} />
    {showActivity && <ActivityPaneLater terminal={currentTerminal} terminals={project.terminals} projectId={project.id}
      installations={project.kind === 'ssh' ? undefined : installations} />}
    {error && !told && <div className="panel-error"><Info size={13} /><span>{t(error)}</span></div>}
  </article>;
}

// The card as the window draws it: one whose props did not change (main's unchanged projects keep their objects) skips its render.
export const ProjectCard = memo(ProjectPanel);
