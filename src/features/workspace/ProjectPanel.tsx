import { memo, startTransition, useEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, CaretLeft, CaretRight, Play, Plus, DotsThree, GitBranch, X, FolderOpen, ArrowCounterClockwise, Info, Globe, ImageSquare, Microphone, UsersThree,
  ClockCounterClockwise } from '@phosphor-icons/react';
import type { AgentsState, Project, ProjectTerminal, Result, RolePermissionsNotice, Settings } from '../../shared/types';
import { askEarlier, nativeBridge } from '../native-session/native-bridge.ts';
import { nativeShown, nativeTells, useNativeValue } from '../native-session/native-store.ts';
import { ProjectTerminals } from '../terminal/ProjectTerminals';
import { leadInUse, terminalInUse, visibleTerminals } from '../terminal/terminal-visibility.ts';
import { setActiveTerminal, showPosition, useActiveTerminal } from '../terminal/active-terminal';
import { ActivityPane } from '../agents/ActivityPane';
import { SubagentChip } from '../agents/SubagentChip';
import { followColumn, teamColumn } from '../agents/team-column.ts';
import { routingRoleName } from '../../shared/routing-command.ts';
import { followSeats } from '../../shared/routing-store.ts';
import { brandIconOf } from '../agents/AgentBrandIcon.ts';
import { toggleDictation, useVoice } from '../voice/voice-input';
import { t } from '../../shared/i18n';
import { shortcut } from '../shortcuts/shortcuts';
import { ProjectImageDialog } from './ProjectImageDialog';
import { skipUnseenInCard } from './card-tab.ts';
import { agentShortLabel } from '../../shared/agent-label.ts';
import { decisionTerminal, revealDecision } from '../../shared/owner-mention.ts';
import { projectState, resourceWords, type ProjectState } from '../../shared/project-state.ts';
import { askingPanes, decisionWait, holdsRound, TaskMessages, taskMessages, WAIT_WORDS } from '../../shared/wait-words.ts';
import { askQuestion } from '../owner-questions/question-list.ts';
import { POSITION_NAMES, positionPanes } from '../../../electron/shared/positions.mjs';
import { atTable, followTables, stepBack } from '../roundtable/roundtable-store.ts';
import { pressingPosition, type Pressing } from './position-badge.ts';

const api = window.agentrix;

import { relativeTime, relativeTimeChange } from '../../shared/time';


// One member is named by its seat; a member without a recorded seat name, or several, are counted.
function membersText(items: ProjectState['items'], one: string, many: string) {
  const seat = items.length === 1 ? items[0].seatName : undefined;
  return seat ? t(one, { seat: routingRoleName(seat, t), name: routingRoleName(seat, t) }) : t(many, { count: items.length });
}

const STATE_CLASS: Record<ProjectState['kind'], string> = { decide: 'is-decide soft-tag', awaiting: 'is-decide soft-tag', stuck: 'is-error', resources: '',
  working: 'is-working', review: 'is-review', error: 'is-error', complete: 'is-complete', idle: '' };

function statusText(project: Project, { kind, items, asks }: ProjectState, failed: boolean) {
  // What waits on the owner's answer comes first: an agent's message that calls the owner (@主人), an open question or a permission request.
  if (asks) return t(WAIT_WORDS[asks]);
  if (kind === 'stuck') return membersText(items, '{name} 卡住了', '{count} 个角色卡住了');
  if (kind === 'resources') return t('等待系统资源');
  if (kind === 'working') return items.length ? membersText(items, '{seat}处理中', '{count} 个角色处理中') : t('正在处理');
  if (kind === 'review') return t('等待你查看');
  if (kind === 'error') return t('需要检查');
  if (kind === 'complete') return t('本轮已完成');
  if (project.status === 'codex') return project.codexActivity === 'interrupted' ? t(failed ? '失败' : '已中断') : t('{agent} 会话中', { agent: agentShortLabel(project.agent ?? 'codex') });
  if (project.status === 'shell') return t('终端就绪');
  if (project.status === 'starting') return project.kind === 'ssh' ? t('正在连接 SSH') : t('正在启动');
  // A session with no terminal (the API) that ended is no exited terminal.
  if (project.status === 'exited') return project.terminals.some(terminal => terminal.nativeMode) ? t('这个会话已经结束') : project.kind === 'ssh' ? t('SSH 终端已退出') : t('终端已退出');
  return t('尚未启动');
}


// How long ago the last round finished. It redraws itself, and only when its words change, while its card shows: the
// window has no clock that redraws every card for it. Inside the sentence its words are small: finished yesterday.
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
  return <span className="panel-meta" title={title}>{t('{time}完成', { time: relativeTime(at, now).toLowerCase() })}</span>;
}

// Expands a project as it was left, or (null) without the file left open in it, which would cover the conversation a badge or a terminal leads to.
// false: the owner keeps what is open instead.
type OpenProject = (id: string, file?: null) => void | Promise<boolean>;

// The message the project's state is about, null while a request that holds a round comes before it.
const askedIn = (project: Project) => project.terminals.some(holdsRound) ? null : project.awaitingDecision ?? null;
// A badge that waits for the owner leads to the card of the question in the left column of its project, which is opened first. A change of the team has no card
// there: its line in the conversation is gone to.
async function showWait(project: Project, focused: boolean, onFocus: OpenProject) {
  if (!focused && await onFocus(project.id, null) === false) return;
  const decision = askedIn(project);
  if (decision && decisionWait(decision, '') === 'permission') revealDecision(project.id, decision); else askQuestion(project.id);
}

// With two positions a badge that waits for the owner, by a question or a new answer, is the way to the conversation it waits in; it expands a small card.
function PositionBadge({ project, pressing, className, status, focused, onFocus, children }: {
  project: Project; pressing: Pressing; className: string; status: string; focused: boolean; onFocus: OpenProject; children: ReactNode;
}) {
  const name = t(POSITION_NAMES[pressing.position]);
  const title = `${name} · ${pressing.badge.wait ? resourceWords(pressing.badge.wait, t) : askedIn(project)?.excerpt || status}`;
  if (pressing.state !== 'decide' && pressing.state !== 'unread') return <span className={className} title={title}>{children}</span>;
  const show = () => {
    if (pressing.state === 'decide') void showWait(project, focused, onFocus); else if (!focused) void onFocus(project.id, null);
    showPosition(project.id, pressing.position);
  };
  return <button type="button" className={`${className} status-button`} title={title} onClick={show} aria-label={[project.name, name, status].join(t('，'))}>{children}</button>;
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

// The terminal whose box the card shows in use, as ProjectTerminals draws it: among the panes on screen (a small card's are its running agents and its
// conversations without a terminal), else the one its start box stands for.
function terminalShown(terminals: ProjectTerminal[], expanded: boolean, pickedId: string | null, talks: (id: string) => boolean) {
  const running = visibleTerminals(terminals, expanded);
  return terminalInUse(terminals.filter(terminal => running.includes(terminal) || !terminal.sessionId && talks(terminal.id)), pickedId)
    ?? terminals.find(terminal => !terminal.ownerShell && (!terminal.sessionId || terminal.status === 'exited')) ?? terminals[0];
}

// The ids of every project with this card one place earlier or later among the cards that show (a search hides the others), as a drag to that place
// orders them; null at either end. The order is read from the grid's slots, which stand in the order the grid is drawn in.
function movedOrder(card: HTMLElement | null, step: -1 | 1): string[] | null {
  const slot = card?.closest<HTMLElement>('[data-project-slot]'), grid = slot?.parentElement;
  if (!slot || !grid) return null;
  const slots = [...grid.querySelectorAll<HTMLElement>(':scope > [data-project-slot]')], shown = slots.filter(item => item.style.display !== 'none');
  const place = shown[shown.indexOf(slot) + step];
  if (!place) return null;
  const order = slots.map(item => item.dataset.projectSlot!), [id] = order.splice(slots.indexOf(slot), 1);
  order.splice(slots.indexOf(place), 0, id);
  return order;
}

// The 更多 menu by keyboard, from its button or an item: up and down move between the items, Escape closes it, back to the button and nothing else,
// and Tab closes it and goes on from the button.
export function menuKeys(event: KeyboardEvent<HTMLElement>, close: () => void) {
  const anchor = event.currentTarget;
  if (event.key === 'Escape' || event.key === 'Tab') {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); }
    close(); anchor.querySelector('button')?.focus();
    return;
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault(); event.stopPropagation();
  const items = [...anchor.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].filter(item => !item.disabled), at = items.indexOf(event.target as HTMLButtonElement);
  const target = event.key === 'ArrowDown' ? at + 1 : at < 0 ? items.length - 1 : at - 1;
  items[(target + items.length) % items.length]?.focus();
}

function MenuButton({ label, open, onClick }: { label: string; open: boolean; onClick: () => void }) {
  return <button type="button" className="icon-button" title={label} aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={onClick}><DotsThree size={20} weight="bold" /></button>;
}

// What stands open over the page and takes an Esc or a click before the column under it.
const LAYERS = 'dialog:modal, [aria-modal="true"]:not(dialog), [role="menu"], [role="listbox"], .tour-layer';
export const layerOpen = () => [...document.querySelectorAll(LAYERS)].some(node => node.checkVisibility());
const TEXT_FIELD = 'input, textarea, [contenteditable="true"]';

// The right column over the conversation goes with an Esc or a click outside it, and as the keyboard takes the focus to what it may cover. Heard before the page:
// the Esc would also stop the reply of the conversation under it. An Esc inside the column is its own (ActivityPane).
export function ColumnDismiss({ projectId }: { projectId: string }) {
  const covers = () => teamColumn()?.projectId === projectId && !!teamColumn()?.over, over = useSyncExternalStore(followColumn, covers, covers);
  useEffect(() => {
    if (!over) return;
    // pointer: the focus is moved by a press, which closes the column by its click or not at all.
    let outside = false, pointer = false;
    const keyed = (event: globalThis.KeyboardEvent) => {
      pointer = false;
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || layerOpen()
        || (event.target as Element).closest('.activity-pane, dialog')) return;
      event.preventDefault(); event.stopPropagation();
      teamColumn()?.close();
    };
    // Judged as it goes down: by the click, a menu it closed is gone.
    const pressed = (event: PointerEvent) => {
      pointer = true;
      outside = event.button === 0 && !(event.target as Element).closest('.activity-pane, .activity-toggle, .panel-menu-anchor') && !layerOpen();
    };
    const clicked = () => {
      pointer = false;
      if (!outside) return;
      outside = false;
      // The owner goes on typing in a field clicked: on the column's button, which takes the focus from anything else, those words would be lost.
      const active = document.activeElement as HTMLElement | null, field = active?.matches(TEXT_FIELD) && !active.closest('.activity-pane');
      if (!field) active?.blur();
      teamColumn()?.close();
      if (field) active!.focus({ preventScroll: true });
    };
    const focused = (event: FocusEvent) => {
      const target = event.target as Element;
      if (!pointer && target.closest('.project-panel') && !target.closest('.activity-pane, .panel-menu-anchor')) teamColumn()?.close();
    };
    document.addEventListener('keydown', keyed, true);
    document.addEventListener('pointerdown', pressed, true);
    document.addEventListener('click', clicked, true);
    document.addEventListener('focusin', focused, true);
    return () => {
      document.removeEventListener('keydown', keyed, true);
      document.removeEventListener('pointerdown', pressed, true);
      document.removeEventListener('click', clicked, true);
      document.removeEventListener('focusin', focused, true);
    };
  }, [over]);
  return null;
}

// The roundtable goes with an Esc, its open answer first. Heard before the message box, where the Esc would stop the lead; what is open over the page or in the
// conversation's own window has it first, and the left column's fields keep theirs.
export function TableDismiss({ projectId }: { projectId: string }) {
  const read = () => atTable(projectId), seated = useSyncExternalStore(followTables, read, read);
  useEffect(() => {
    if (!seated) return;
    const keyed = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || layerOpen() || document.querySelector('.native-panel')
        || (event.target as Element).closest('.focus-sidebar, dialog')) return;
      event.preventDefault(); event.stopPropagation();
      stepBack(projectId);
    };
    document.addEventListener('keydown', keyed, true);
    return () => document.removeEventListener('keydown', keyed, true);
  }, [seated, projectId]);
  return null;
}

// The called models of a lead that works alone. With a team (conductor mode) the right column tells of them.
export function WithoutTeam({ projectId, children }: { projectId: string; children: ReactNode }) {
  const [alone, setAlone] = useState(false);
  useEffect(() => followSeats(projectId, null, info => setAlone(!info?.conductor)), [projectId]);
  return alone ? children : null;
}

// Built after the click that expands the card, in a render of its own: with it, the flight's first frame waited for the whole pane. The card keeps its column free.
export function ActivityPaneLater(props: ComponentProps<typeof ActivityPane>) {
  const [built, setBuilt] = useState(false);
  useEffect(() => { startTransition(() => setBuilt(true)); }, []);
  return built ? <ActivityPane {...props} /> : null;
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
  onFocus: OpenProject;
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
  // A card put back on the page plays the entrance of what stands in it again, so the mark of one not started came well after its card. The marks it has are
  // noted as shown (workspace.css, [data-shown]) while it is away (another project is open, or a search hides it), with any
  // that came meanwhile; a later one enters as ever.
  useEffect(() => {
    if (!hidden) return;
    const note = () => card.current?.querySelectorAll<HTMLElement>('.lead-start-mark').forEach(mark => { mark.dataset.shown = ''; });
    note();
    return note;
  }, [hidden]);
  // Of two positions the Researcher's conversation is the one in use until another is picked.
  const activeTerminalId = useActiveTerminal(project.id) ?? positionPanes(project)?.researcher ?? null;
  const terminals = visibleTerminals(project.terminals, focused);
  const first = terminals[0];
  const currentTerminal = useNativeValue(all => terminalShown(project.terminals, focused, activeTerminalId, id => all.has(id) && nativeShown(all.get(id))));
  const multiple = terminals.length > 1;
  // 重启当前项目 restarts the panes that run; with none there is nothing to offer.
  const restartable = project.terminals.some(terminal => terminal.status !== 'stopped');
  // A server's terminal that ended has lost its connection: its button says what the menu says.
  const reconnect = project.kind === 'ssh' && t('重新连接 SSH');
  // Without the right column an expanded project keeps the menu alone of these; CSS shows it only where that column folds, or where there is none (workspace.css).
  const showHeaderActions = !focused || activityOpen;
  const hasTerminal = !!first?.sessionId;
  const stopped = first?.status === 'stopped' || first?.status === 'exited';
  const addTerminal = async () => {
    const id = await onAction(api.addTerminal(project.id, true));
    if (id) { setActiveTerminal(project.id, id); if (!focused) onFocus(project.id, null); }
  };
  const completionAge = project.lastCompletedAt === null ? Infinity : Date.now() - project.lastCompletedAt;
  // An answer of the Researcher shows as one while the manager works on.
  const asking = useNativeValue(all => askingPanes(project.terminals, all));
  const pressing = pressingPosition(project, asking), working = pressing?.state !== 'unread' && project.cliActive && project.codexActivity === 'working';
  const freshCompletion = !!project.unread && !working && completionAge >= 0 && completionAge < 9000;
  const state = pressing?.badge ?? projectState(project, asking), byMembers = state.items.length > 0;
  // The time a round finished stands beside the words of one that did, and of a session at rest: not one that was stopped or not started (尚未启动).
  const halted = project.status === 'stopped' || (pressing ? pressing.state === 'stopped' : project.codexActivity === 'interrupted');
  const finished = state.kind === 'complete' || state.kind === 'review' || state.kind === 'idle' && !halted;
  // The fresh-completion mark lasts its first nine seconds; the card drops it on time without waiting for another render.
  const [, settle] = useState(0);
  useEffect(() => {
    if (!freshCompletion) return;
    const timer = setTimeout(() => settle(count => count + 1), 9000 - completionAge);
    return () => clearTimeout(timer);
  }, [freshCompletion, project.lastCompletedAt]);
  // A new turn starts the edge and dot together; ordinary renders keep their clock.
  const signalKey = `${working ? 'working' : 'rest'}:${project.lastCompletedAt}`;
  // Only a stop is an interruption: a turn that ended by an error failed, as the native session of the same run says (MainModel).
  const failed = useNativeValue(all => project.terminals.some(({ id, codexActivity, nativeRuntimeSessionId }) => {
    const native = codexActivity === 'interrupted' && nativeRuntimeSessionId ? all.get(id)?.model : null;
    return native?.identity?.runtimeSessionId === nativeRuntimeSessionId && native?.turn.status === 'failed';
  }));
  const badgeClass = `status-badge ${STATE_CLASS[state.kind]}`, status = pressing?.state === 'stopped' ? t('已停止') : statusText(project, state, failed);
  // The tag keeps to its few words; how much is free is in its tooltip.
  const statusTitle = state.wait ? resourceWords(state.wait, t) : status;
  // A state of the members is not the Orchestrator's: a neutral mark stands in for its brand there.
  const speaker = pressing?.pane ?? project, Brand = byMembers ? UsersThree : speaker.cliActive && speaker.agent ? brandIconOf(speaker.agent) : null;
  const badge = <><span key={signalKey} className="status-dot" aria-hidden="true" />{Brand && <Brand size={12} aria-hidden="true" />}<span>{status}</span></>;
  // The word of a wait is the way to its question: it expands a small card (an explicit action, as the header is) and picks the pane that asks.
  const showDecision = () => {
    void showWait(project, focused, onFocus);
    const terminal = project.terminals.find(holdsRound) ?? decisionTerminal(project);
    if (terminal) setActiveTerminal(project.id, terminal.id);
  };
  useEffect(() => {
    if (!menuOpen) return;
    const dismiss = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node)) setMenuOpen(false); };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [menuOpen]);
  // A shortcut can open or leave the project under its menu, which would wait there, placed for the card's old size; so it would as the column goes.
  useEffect(() => setMenuOpen(false), [focused, hidden, activityOpen]);
  // The chosen row goes with the menu, so the menu's button takes the focus first; a dialog the row opens gives it back there.
  const action = (callback: () => void) => { menu.current?.querySelector('button')?.focus({ preventScroll: true }); setMenuOpen(false); callback(); };
  const move = (step: -1 | 1) => action(() => {
    const order = movedOrder(card.current, step);
    if (order) void onAction(api.reorderProjects(order));
  });
  // Drawn in the shell, not in the card: a notification can open another project meanwhile, and a modal dialog in a hidden card is unseen but blocks the window.
  const imageHost = imageOpen && card.current?.closest('.app-shell');
  // A sentence a pane already tells is not said again under the card: its native view's, or why main holds no session on it, which its conversation says.
  // Only that yes or no is read from the native sessions, so their news renders the card only when it changes the answer.
  const error = project.error;
  const nativeTold = useNativeValue(all => !!error && project.terminals.some(terminal => nativeTells(all.get(terminal.id), error)));
  // A pane that shows a session, also one that ended and can be read on, tells that session's own reason only.
  const toldByPane = useNativeValue(all => !!error && project.terminals.some(terminal => !terminal.sessionId && !terminal.nativeRuntimeSessionId
    && !terminal.ownerShell && terminal.error === error && !nativeShown(all.get(terminal.id))));
  const told = nativeTold || toldByPane;
  const showActivity = focused && activityOpen;
  // Whether a pane shows a conversation, as ProjectTerminals draws them for the expanded project: all but a terminal and the owner's own not yet opened.
  // Not only while `focused`: an open file covers the conversation, which keeps its place under it.
  const reading = useNativeValue(all => project.terminals.some(({ id, sessionId, ownerShell }) =>
    !sessionId && (!ownerShell || all.has(id) && nativeShown(all.get(id)))));
  // The lead's pane, where it shows a session and main can go back to an earlier conversation: the menu opens the list of them in it.
  // With the owner's own split shell in use it is the one of before, as on the left (AgentSidebar.tsx).
  const lastLead = useRef<string | null>(null), lead = leadInUse(project.terminals, activeTerminalId, lastLead.current);
  if (lead && !lead.ownerShell) lastLead.current = lead.id;
  const talking = useNativeValue(all => { const native = lead && !lead.sessionId ? all.get(lead.id) : undefined; return !!native && nativeShown(native); });
  // Only which terminal records: a draft or a state that changes as the owner talks renders no card.
  const recording = useVoice(voice => voice.recording) === currentTerminal?.id;
  return <article ref={card}
    className={`project-panel ${showActivity ? 'has-activity' : ''} ${project.unread && !working ? 'has-unread' : ''} ${freshCompletion ? 'attention-active' : ''} ${working ? 'is-working' : ''} ${state.kind === 'complete' ? 'round-complete' : ''} ${focused ? 'is-focused' : ''} ${navTarget ? 'is-nav-target' : ''} ${project.error ? 'has-error' : ''} ${dragging ? 'drag-source' : ''} ${dropTarget ? 'drop-target' : ''} ${reading ? 'has-reading' : ''} ${menuOpen ? 'has-menu' : ''}`}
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
        {project.branch && <small><GitBranch size={12} />{project.branch}</small>}
        {project.kind === 'ssh' && <small className="ssh-project-label"><Globe size={12} />{project.ssh?.host}</small>}
      </button>
      {finished && !!project.lastCompletedAt && <CompletedAgo at={project.lastCompletedAt} live={!hidden} title={focused ? project.path : undefined} />}
      {showHeaderActions && (pressing
        ? <PositionBadge project={project} pressing={pressing} className={badgeClass} status={status} focused={focused} onFocus={onFocus}>{badge}</PositionBadge>
        : state.kind === 'decide'
        ? <button type="button" className={`${badgeClass} status-button`} title={askedIn(project)?.excerpt || status} onClick={showDecision}
          aria-label={[project.name, status].join(t('，'))}>{badge}</button>
        : state.kind === 'review' && !focused
        ? <button type="button" className={`${badgeClass} status-button`} title={status} onClick={() => onFocus(project.id, null)} aria-label={t('查看 {name} 的完成结果', { name: project.name })}>{badge}</button>
        : <span className={badgeClass} title={statusTitle}>{badge}</span>)}
      {/* The way into the sub-agent views where CSS hides the activity pane (a narrow window); never on a small card. */}
      {focused && lead && !positionPanes(project) && <WithoutTeam projectId={project.id}>
        <SubagentChip terminal={lead} terminals={project.terminals} /></WithoutTeam>}
      {!multiple && stopped && hasTerminal && <button className="text-button panel-action" aria-label={reconnect || t('重新启动')}
        onClick={() => onAction(api.startTerminal(first.id))}><Play size={12} weight="fill" /><span>{reconnect || t('重启')}</span></button>}
      <div className="panel-menu-anchor" ref={menu} onKeyDown={menuOpen ? event => menuKeys(event, () => setMenuOpen(false)) : undefined}>
        <MenuButton label={t('{name} 的更多操作', { name: project.name })} open={menuOpen} onClick={() => setMenuOpen(!menuOpen)} />
        {menuOpen && <div ref={placeMenu} className="dropdown panel-menu" role="menu">
          {!focused && <button role="menuitem" onClick={() => action(() => onFocus(project.id))}><ArrowRight size={16} />{t('进入会话')}</button>}
          {/* While it records, the microphone over the card shows it; choosing this again inserts what was said. */}
          {currentTerminal && <button role="menuitem" onClick={() => action(() => void toggleDictation(currentTerminal.id, currentTerminal.sessionId, onError, project.name))}><Microphone size={16} />{recording ? t('结束录音并插入') : t('语音输入')}<span className="menu-shortcut" aria-hidden="true">{shortcut('voice')}</span></button>}
          {talking && nativeBridge()?.openHistory && <button role="menuitem" onClick={() => action(() => askEarlier(lead.id))}><ClockCounterClockwise size={16} />{t('以前的对话')}</button>}
          <button role="menuitem" onClick={() => action(() => void addTerminal())}><Plus size={16} />{t('新建终端并分屏')}<span className="menu-shortcut" aria-hidden="true">{shortcut('newTerminal')}</span></button>
          <button role="menuitem" onClick={() => action(() => onRevealProject(project.id))}><FolderOpen size={16} />{t('打开项目目录')}</button>
          <button role="menuitem" onClick={() => action(() => setImageOpen(true))}><ImageSquare size={16} />{t('项目图片…')}</button>
          {/* What dragging the header does, by the menu: an expanded project has no place to move to. */}
          {!focused && <><button role="menuitem" disabled={!movedOrder(card.current, -1)} onClick={() => move(-1)}><CaretLeft size={16} />{t('前移')}</button>
            <button role="menuitem" disabled={!movedOrder(card.current, 1)} onClick={() => move(1)}><CaretRight size={16} />{t('后移')}</button></>}
          {restartable && <button role="menuitem" onClick={() => action(() => { onAction(api.restartProject(project.id)); })}>
            <ArrowCounterClockwise size={16} />{reconnect || t('重启当前项目')}</button>}
          <div className="menu-divider" />
          <button role="menuitem" className="danger-text" onClick={() => action(() => { onAction(api.removeProject(project.id)); })}><X size={16} />{t('移除项目')}<span className="menu-shortcut" aria-hidden="true">{shortcut('removeProject')}</span></button>
        </div>}
      </div>
    </header>
    {focused && <><ColumnDismiss projectId={project.id} /><TableDismiss projectId={project.id} /></>}
    {imageHost && createPortal(<ProjectImageDialog project={project} index={index} onClose={() => setImageOpen(false)} />, imageHost)}
    <TaskMessages.Provider value={taskMessages(project.work)}><ProjectTerminals project={project} visible={!hidden} paused={paused} focused={focused} fontSize={fontSize} activeId={activeTerminalId}
      setActiveId={id => setActiveTerminal(project.id, id)} onExpand={() => onFocus(project.id, null)} onAction={onAction}
      onError={onError} onOpenLink={onOpenLink} roleNotice={roleNotice} language={language} shortcuts={shortcuts} /></TaskMessages.Provider>
    {showActivity && <ActivityPaneLater terminal={lead} terminals={project.terminals} projectId={project.id} work={project.work}
      installations={project.kind === 'ssh' ? undefined : installations} />}
    {error && !told && <div className="panel-error"><Info size={12} /><span>{t(error)}</span></div>}
  </article>;
}

// The card as the window draws it: one whose props did not change (main's unchanged projects keep their objects) skips its render.
export const ProjectCard = memo(ProjectPanel);
