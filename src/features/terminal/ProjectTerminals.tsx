import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowCounterClockwise, ArrowLeft, Check, Clock, DotsSixVertical, Stop, Terminal as TerminalIcon, Warning, WarningCircle, X, XCircle } from '@phosphor-icons/react';
import { LeadStart } from './LeadStart';
import { TerminalPane } from './TerminalPane';
import { openResearcher, pick, positionShown } from './position-shown.ts';
import { watchSplitEdges } from './split-tools.ts';
import { terminalInUse, visibleTerminals } from './terminal-visibility.ts';
import { NativePathNote } from '../native-session/NativePathNote';
import { NativeToast } from '../native-session/NativeToast';
import { NativeSessionView } from '../native-session/NativeSessionView';
import { handDrafts, handsDrafts, useHandoff, type Handoff } from '../native-session/draft-handoff.ts';
import { ensureNativeSession, nativeShown, useNativeValue } from '../native-session/native-store.ts';
import { TERMINAL_SPLITS, useReorder } from '../workspace/useProjectReorder';
import type { AgentsState, Project, ProjectTerminal, Result, RolePermissionsNotice, Settings } from '../../shared/types';
import { t } from '../../shared/i18n';
import { notePanes, opensInMain, paneOf, POSITION_NAMES, positionOf, type Position } from '../../shared/position-panes.ts';
import { ManagerOf } from '../../shared/position-bar.ts';
import { managerState, positionStates, positionWord, type PositionState } from '../../shared/position-state.ts';
import { askingPanes } from '../../shared/wait-words.ts';
import { HeldWork } from '../manager-work/HeldWork';
import { openTasks, partsBack, taskAtWork, titleOf } from '../manager-work/work-list.ts';
import './position-head.css';

// The draft handoff of a run-mode switch, bound to its terminal by the card whatever the card shows (the native view or the owner's terminal),
// so a switch never waits for a view that is not there: a card without a message box hands over an empty draft. The views never reach the bridge.
// The handoff is read again on any native session's news; it and the view under it stay the same objects until one of its own values changes (`take`
// only hands over `incoming`), so another session's news draws nothing here.
// children is a new function on each of the card's renders, so the view is drawn again only when the handoff or a value it reads (`deps`, the same
// length every time) changes: the card's renders with nothing new for this split, as another split's news, keep its element and React skips it.
function WithHandoff({ terminal, deps, children }: { terminal: ProjectTerminal; deps: readonly unknown[]; children: (handoff: Handoff) => ReactNode }) {
  const read = useHandoff(terminal.id, terminal.nativeRuntimeSessionId ?? null, terminal.switchState);
  const handoff = useMemo(() => read, [read.locked, read.offer, read.incoming]); // eslint-disable-line react-hooks/exhaustive-deps -- take follows incoming
  return <>{useMemo(() => children(handoff), [handoff, ...deps])}</>; // eslint-disable-line react-hooks/exhaustive-deps -- deps name what children reads
}

// How many splits fit side by side in this width: the grid renders again only when that changes, not on every pixel of a resize.
export const columnCap = (width: number) => (width < 600 ? 1 : width < 1150 ? 2 : 3);

// Main that cannot be asked, or has not answered in this long, is one that could not be read: a message that waits for it goes to main, which says what is wrong.
const AGENTS_MS = 5000;
function useInstalledAgents(local: boolean) {
  const [agents, setAgents] = useState<AgentsState | null | 'unreadable'>(null);
  useEffect(() => {
    const api = typeof window === 'undefined' ? undefined : window.agentrix;
    if (!local || !api) return;
    let active = true, changed = false;
    const off = api.onAgents?.(state => { changed = true; if (active) setAgents(state); });
    const read = (state: AgentsState | 'unreadable') => { if (active && !changed) setAgents(state); };
    const timer = setTimeout(() => read('unreadable'), AGENTS_MS);
    void api.getAgents?.().then(result => result.ok ? result.value : 'unreadable' as const, () => 'unreadable' as const).then(state => { clearTimeout(timer); read(state); });
    return () => { active = false; clearTimeout(timer); off?.(); };
  }, [local]);
  return local ? agents : null;
}

// What stands over the conversation of a lead that is two positions. An open project has the Researcher's with nothing over it; the manager's, opened from its card in the first
// tab, has the way back. A small card has the Researcher's always, under one quiet line on the manager: words only, which expand nothing.
const ICONS: Partial<Record<PositionState, typeof Check>> = { decide: WarningCircle, stuck: Warning, memory: Clock, error: XCircle, stopped: Stop, done: Check };
const FILLED: ReadonlySet<PositionState> = new Set(['decide', 'stuck', 'error', 'stopped']);
function PositionMark({ state }: { state: PositionState }) {
  const Icon = ICONS[state];
  return <span className={`position-mark is-${state}`} aria-hidden="true">{Icon ? <Icon size={12} weight={FILLED.has(state) ? 'fill' : 'bold'} /> : <i />}</span>;
}

// The word of a position's state, as the card's badge has it. What a session waits with is read from its requests, so their news draws this again only when the word changes.
function useStateWord(project: Project, position: Position, state: PositionState) {
  const pane = project.terminals.find(({ id }) => id === project.positions![position]);
  return useNativeValue(all => positionWord(state, project, pane, askingPanes(pane ? [pane] : [], all)));
}

function ManagerLine({ project, state, word }: { project: Project; state: PositionState; word: string }) {
  const open = openTasks(project.work), task = taskAtWork(project.work), all = task?.parts.length ?? 0, done = task ? partsBack(task) : 0;
  const rest = open.length ? '' : t(project.work?.tasks.length ? '没有未完成的任务' : '还没有任务'), title = task ? titleOf(task, t) : rest;
  return <p className="work-line"><PositionMark state={state} /><b>{t(POSITION_NAMES.manager)}</b><span>{t(word)}</span>
    <span className="work-line-title" title={title || undefined}>{title}</span>
    {all > 0 && <span className="work-line-count"><span aria-hidden="true">{done} / {all}</span><i>{t('{done} / {all} 部分已交回', { done, all })}</i></span>}</p>;
}

// Whether something stands over the conversations, for the grid's rows.
const hasHead = (shown: Position | null, focused: boolean) => !!shown && (!focused || shown === 'manager');

// It is there as long as the two positions are, drawn or not. The Researcher is shown first, as its pane comes, and again once the project is a small card; what the owner had not sent
// to the manager goes to the Researcher, who alone is written to. It goes back to the one conversation as the two are joined, before the words of the closed pane are forgotten (App.tsx).
function PositionHead({ project, shown, focused }: { project: Project; shown: Position; focused: boolean }) {
  const { researcher, manager } = project.positions!, news = positionStates(project)!.researcher, state = managerState(project)!;
  const newsWord = useStateWord(project, 'researcher', news), word = useStateWord(project, 'manager', state);
  useLayoutEffect(() => {
    openResearcher(project);
    const stop = handsDrafts(manager, researcher);
    // It also goes with its card, which joins nothing.
    return () => { stop(); if (!paneOf(project.id, 'researcher')) handDrafts(researcher, manager); };
  }, [researcher, manager]); // eslint-disable-line react-hooks/exhaustive-deps -- once for each pair of panes
  useLayoutEffect(() => { if (!focused && positionShown(project) === 'manager') pick(project.id, researcher); }, [focused]); // eslint-disable-line react-hooks/exhaustive-deps -- as it folds
  if (!focused) return <ManagerLine project={project} state={state} word={word} />;
  if (!hasHead(shown, focused)) return null;
  return <div className="work-back">
    <button type="button" onClick={() => pick(project.id, researcher)}><ArrowLeft size={16} /><span>{t('回到研究员')}</span>
      {(news === 'decide' || news === 'unread') && <span className={`soft-tag is-${news}`}>{t(newsWord)}</span>}</button>
    <h2>{t(POSITION_NAMES.manager)}<small>{t(word)} · {t('只能看')}</small></h2>
  </div>;
}

export function ProjectTerminals({ project, visible: projectVisible = true, paused = false, focused, fontSize, activeId, setActiveId, onExpand, onAction, onError,
  onOpenLink, roleNotice, language, shortcuts }: {
  project: Project; visible?: boolean; focused: boolean; fontSize: number; activeId: string | null; setActiveId: (id: string) => void; onExpand: () => void;
  // Another project is expanded: each native view rests (no redraws, no clock) until the card shows again; its handoff stays bound below.
  paused?: boolean;
  roleNotice?: RolePermissionsNotice & { dismiss: () => void; onShown?: () => void };
  // Not read here: the words and key labels the split views draw follow these settings, so a view kept from the last render must not keep old ones.
  language?: Settings['language']; shortcuts?: Settings['shortcuts'];
  onAction: <T,>(promise: Promise<Result<T>>) => Promise<T | undefined>;
  onError: (message: string) => void; onOpenLink: (projectId: string, target: string) => void;
}) {
  const area = useRef<HTMLDivElement>(null);
  const [cap, setCap] = useState(columnCap(600));
  const terminals = project.terminals, agents = useInstalledAgents(project.kind === 'local');
  // A session without a terminal (the Claude API or Codex's app-server) has no pty to be "active" by: the native view stands where a terminal's would.
  // Only which splits show one is read from the native sessions (their ids, one line each), so their news renders the grid only when that changes.
  const nativeIds = useNativeValue(all => terminals.flatMap(terminal => !terminal.sessionId && nativeShown(all.get(terminal.id)) ? [terminal.id] : []).join('\n'));
  const natives = useMemo(() => new Set(nativeIds.split('\n')), [nativeIds]), isNative = (terminal: ProjectTerminal) => natives.has(terminal.id);
  notePanes(project);
  // Which of two positions is shown, null with one lead. Every pick changes activeId, so it is read as the card is drawn. A small card has the Researcher's alone.
  const picked = positionShown(project), talking = picked && !focused ? 'researcher' : picked, headed = hasHead(talking, focused);
  const placeOf = (terminal: ProjectTerminal) => positionOf(project, terminal.id);
  const base = new Set(visibleTerminals(terminals, focused).map(terminal => terminal.id));
  // The two positions have one place between them, for the one shown.
  const visible = terminals.filter(terminal => placeOf(terminal) ? placeOf(terminal) === talking : base.has(terminal.id) || !focused && isNative(terminal));
  const visibleIds = new Set(visible.map(terminal => terminal.id));
  const multiple = visible.length > 1;
  const columns = Math.min(Math.max(1, Math.ceil(Math.sqrt(visible.length))), cap);
  const rows = Math.max(1, Math.ceil(visible.length / columns));
  const selected = terminalInUse(visible, activeId)?.id ?? null;
  // A small card's start takes a free pane that is not the owner's own terminal, else opens a split of its own (`split`).
  const launcherTerminal = terminals.find(terminal => !terminal.ownerShell && (!terminal.sessionId || terminal.status === 'exited')) ?? terminals[0];
  const runningCount = terminals.filter(terminal => terminal.sessionId && terminal.status !== 'exited' && terminal.status !== 'stopped').length;
  // The card's latest callbacks, so the split views keep one newTerminal and one openLink while the card renders around them.
  const latest = useRef({ setActiveId, onExpand, focused, paused, onAction, onOpenLink });
  latest.current = { setActiveId, onExpand, focused, paused, onAction, onOpenLink };
  const projectId = project.id;
  // A terminal of the owner's own, as 新建终端并分屏 opens. It expands the small card it was asked from, unless the owner opened another
  // project meanwhile; asked from an expanded project the owner has since left, it brings nobody back.
  const newTerminal = useMemo(() => async () => {
    const small = !latest.current.focused;
    const id = await latest.current.onAction(window.agentrix.addTerminal(projectId, true));
    if (!id) return;
    const { setActiveId: pick, focused: expanded, paused: away, onExpand: expand } = latest.current;
    pick(id); if (small && !expanded && !away) expand();
  }, [projectId]);
  const openLink = useMemo(() => (target: string) => latest.current.onOpenLink(projectId, target), [projectId]);
  // A window opened (or reloaded) onto a native session that runs asks once for it; terminals with a pty have none. Main's word on the session it
  // holds goes with it: a pane main holds none on (a restart that failed) is the conversation with its message box again, not the ended session,
  // unless that one broke off and can be gone back into (native-store.ts followMain).
  useEffect(() => { for (const terminal of terminals) if (!terminal.sessionId) ensureNativeSession(terminal.id, terminal.nativeRuntimeSessionId ?? null); }, [terminals]);
  useEffect(() => {
    const node = area.current; if (!node) return;
    let told: number | null = null;
    const observer = new ResizeObserver(() => { const cap = columnCap(node.clientWidth); if (cap !== told) setCap(told = cap); });
    observer.observe(node); return () => observer.disconnect();
  }, []);
  useEffect(() => area.current ? watchSplitEdges(area.current) : undefined, []);
  // The splits are dragged by their grip to another place, the way project cards are on the grid; each keeps its
  // terminal, and the order is saved for the project.
  const reorder = useReorder(multiple, project.id, terminals.map(terminal => terminal.id), ids => onAction(window.agentrix.reorderTerminals(project.id, ids)), TERMINAL_SPLITS);
  const records = new Map(terminals.map(terminal => [terminal.id, terminal]));
  const ordered = reorder.order ? reorder.order.flatMap(id => records.get(id) ?? []) : terminals;
  // Under their row, the first in the grid.
  const shown = talking ? [...terminals.filter(placeOf), ...ordered.filter(terminal => !placeOf(terminal))] : ordered;
  return <div ref={area} className={`panel-terminal-area terminal-grid ${multiple ? 'has-splits has-terminals' : ''}${headed ? ' has-positions' : ''}${!focused && project.heldWork ? ' has-held' : ''} ${reorder.drag ? 'is-reordering' : ''}`} style={{ '--terminal-columns': columns, '--terminal-rows': rows } as CSSProperties}
    onPointerDown={reorder.onPointerDown} onClickCapture={reorder.onClickCapture}>
    {talking && <PositionHead project={project} shown={talking} focused={focused} />}
    {/* Open, the project has it in the left column. */}
    {!focused && <HeldWork project={project} card />}
    {shown.map(terminal => {
      const native = isNative(terminal), position = placeOf(terminal);
      if (!focused && !terminal.sessionId && !native && !position) return null;
      const stopped = terminal.status === 'stopped' || terminal.status === 'exited';
      const name = `${project.name} ${position ? t(POSITION_NAMES[position]) : terminal.title}`;
      // The position not shown rests as a covered card does.
      const resting = paused || !!position && position !== talking;
      // Everything the split's view below reads besides its handoff. It reads the terminal's values from here, never the terminal: that is a new object
      // with each token count and step of a working card, which the view does not show.
      const { id, sessionId, ownerShell, agentStarting, error, switchState = null, awaitingDecision = null, nativeRuntimeSessionId = null, waitingFor = null } = terminal;
      const noted = projectVisible && visibleIds.has(id) && roleNotice?.terminalId === id;
      const roleAwaiting = !!terminal.agentUsage?.calls?.some(call => call.items.some(item => item.awaiting));
      const opening = opensInMain(id);
      const viewDeps = [id, sessionId, ownerShell, agentStarting, error, switchState, awaitingDecision, nativeRuntimeSessionId, waitingFor, roleAwaiting, native, focused,
        selected === terminal.id, fontSize, resting, agents, projectVisible, visibleIds.has(terminal.id),
        roleNotice?.terminalId === terminal.id ? roleNotice : undefined, project.id, project.kind, onError, onAction, newTerminal, openLink,
        language, shortcuts, position, opening];
      return <div key={terminal.id} className={`terminal-slot ${reorder.drag?.id === terminal.id ? 'drag-placeholder' : ''}`} data-terminal-slot={terminal.id} style={{ display: visibleIds.has(terminal.id) ? undefined : 'none' }}>
      <section className={`terminal-split ${selected === terminal.id ? 'is-active-terminal' : ''} ${reorder.drag?.id === terminal.id ? 'drag-source' : ''} ${reorder.drag?.targetId === terminal.id ? 'drop-target' : ''}`} data-terminal-id={terminal.id} data-session-id={terminal.sessionId || ''} data-codex-active={terminal.cliActive} aria-label={name} onPointerDownCapture={() => setActiveId(terminal.id)} onFocusCapture={() => setActiveId(terminal.id)}>
        {/* Only with several splits: the drag grip (splits are reordered by it), restart and close, in the corner. They lie over the conversation, so they show only
            with the pointer at the split's top edge, the keyboard on one of them, or the split being dragged. */}
        {multiple && <div className="terminal-split-tools">
          {!position && <span className="terminal-split-grip" title={t('拖动调整顺序')} aria-hidden="true"><DotsSixVertical size={16} /></span>}
          <button className="icon-button" title={t('重启此终端')} aria-label={t('重启 {name}', { name })}
            onClick={() => void onAction(window.agentrix.restartTerminal(terminal.id))}><ArrowCounterClockwise size={12} /></button>
          {!position && <button className="icon-button" title={t('关闭此终端')} aria-label={t('关闭 {name}', { name })}
            onClick={() => void onAction(window.agentrix.closeTerminal(terminal.id))}><X size={12} /></button>}
        </div>}
        <ManagerOf.Provider value={position === 'manager' ? project : null}><WithHandoff terminal={terminal} deps={viewDeps}>{handoff => <div className="terminal-split-body" data-reading={native || !!agentStarting} data-noted={noted || undefined}>
          {/* The note of a run-mode switch that did not go as chosen; the native view draws a change in flight and its question. */}
          <NativePathNote terminalId={id} switchState={switchState} sessionId={nativeRuntimeSessionId} />
          {sessionId ? <TerminalPane id={id} sessionId={sessionId}
            fontSize={fontSize} focused={focused && selected === id && !agentStarting}
            shown={projectVisible && visibleIds.has(id)}
            onError={onError} onOpenLink={(_id, target) => openLink(target)} remote={project.kind === 'ssh'} />
            : native ? <NativeSessionView terminalId={id} projectId={project.id} autoFocus={focused && selected === id} paused={resting} position={position}
              switchState={switchState} handoff={handoff}
              decision={awaitingDecision} waitingFor={waitingFor} roleAwaiting={roleAwaiting}
              onError={onError} onOpenLink={openLink} />
            // The owner's own terminal is only ever a terminal: with no shell yet it offers to open one, never the orchestrator's CLI.
            : ownerShell ? <div className="owner-terminal-start">
              <button type="button" className="text-button" onClick={() => void onAction(window.agentrix.startTerminal(id))}><TerminalIcon size={12} />{t('打开终端')}</button>
            </div>
            // No session yet: the conversation with its message box. The orchestrator seat's CLI starts here once this split is the one in use of an
            // expanded project, or with the owner's first message.
            : <LeadStart terminalId={id} projectId={project.id} kind={project.kind} agents={agents} armed={projectVisible && focused && selected === id} position={position} opening={opening}
              error={error} onAction={onAction} onNewTerminal={() => void newTerminal()} onError={onError} onOpenLink={openLink} />}
          {noted && <NativeToast text={roleNotice.message} onDismiss={roleNotice.dismiss} onShown={roleNotice.onShown} />}
        </div>}</WithHandoff></ManagerOf.Provider>
        {multiple && stopped && terminal.sessionId && <button className="button secondary small terminal-split-restart"
          onClick={() => void onAction(window.agentrix.startTerminal(terminal.id))}>{t(project.kind === 'ssh' ? '重新连接 SSH' : '重新启动')}</button>}
      </section></div>;
    })}
    {/* A small card starts nothing by itself: opening the app with many projects starts no CLI until the owner sends one a message. It is one
        box for the card, whichever pane it starts in: the split its own start adds must not mount it anew and drop its words and its notice. */}
    {!focused && !visible.length && <LeadStart terminalId={launcherTerminal.id} projectId={project.id} kind={project.kind} agents={agents} armed={false} split
      error={launcherTerminal.error} onAction={onAction} onNewTerminal={() => void newTerminal()} onError={onError}
      onOpenLink={openLink} runningCount={runningCount} onExpand={onExpand} image={project.image} />}
  </div>;
}
