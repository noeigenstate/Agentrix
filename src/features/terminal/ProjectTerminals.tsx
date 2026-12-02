import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowCounterClockwise, DotsSixVertical, Terminal as TerminalIcon, X } from '@phosphor-icons/react';
import { BackgroundPane, SubagentPane } from '../agents/SubagentPane';
import { closeSplit, isBackgroundCall, splitsOf, useSplits } from '../agents/subagent-splits.ts';
import { LeadStart } from './LeadStart';
import { TerminalPane } from './TerminalPane';
import { LeadSync } from './lead-sync';
import { FolderTrust } from './folder-trust.ts';
import { terminalInUse, visibleTerminals } from './terminal-visibility.ts';
import { ReadingView } from '../reading/ReadingView';
import { readingShown, syncReading, useRawTerminals } from '../reading/reading-mode';
import { NativePathNote } from '../native-session/NativePathNote';
import { NativeToast } from '../native-session/NativeToast';
import { NativeSessionView } from '../native-session/NativeSessionView';
import { useHandoff, type Handoff } from '../native-session/draft-handoff.ts';
import { ensureNativeSession, nativeShown, useNativeValue } from '../native-session/native-store.ts';
import { TERMINAL_SPLITS, useReorder } from '../workspace/useProjectReorder';
import type { AgentsState, Project, ProjectTerminal, Result, RolePermissionsNotice } from '../../shared/types';
import { t } from '../../shared/i18n';

// The draft handoff of a run-mode switch, bound to its terminal by the card whatever the card shows (the reading view, the native view or the raw terminal),
// so a switch never waits for a view that is not there: a card without a message box hands over an empty draft. The views never reach the bridge.
// The handoff is read again on any native session's news; it and the view under it stay the same objects until one of its own values changes (`take`
// only hands over `incoming`), so another session's news draws nothing here.
function WithHandoff({ terminal, children }: { terminal: ProjectTerminal; children: (handoff: Handoff) => ReactNode }) {
  const surface = terminal.sessionId ? 'terminal' : terminal.nativeMode === 'claude-sdk' ? 'api' : terminal.nativeMode ? 'native' : null;
  const read = useHandoff(terminal.id, terminal.nativeRuntimeSessionId ?? null, terminal.switchState, surface);
  const handoff = useMemo(() => read, [read.locked, read.offer, read.incoming]); // eslint-disable-line react-hooks/exhaustive-deps -- take follows incoming
  return <>{useMemo(() => children(handoff), [children, handoff])}</>;
}

function useInstalledAgents(local: boolean) {
  const [agents, setAgents] = useState<AgentsState | null>(null);
  useEffect(() => {
    const api = typeof window === 'undefined' ? undefined : window.agentrix;
    if (!local || !api?.getAgents) return;
    let active = true, changed = false;
    const off = api.onAgents?.(state => { changed = true; if (active) setAgents(state); });
    void api.getAgents().then(result => { if (active && !changed && result.ok) setAgents(result.value); }, () => {});
    return () => { active = false; off?.(); };
  }, [local]);
  return local ? agents : null;
}

export function ProjectTerminals({ project, visible: projectVisible = true, focused, fontSize, activeId, setActiveId, onExpand, onAction, onError, onOpenLink, roleNotice }: {
  project: Project; visible?: boolean; focused: boolean; fontSize: number; activeId: string | null; setActiveId: (id: string) => void; onExpand: () => void;
  roleNotice?: RolePermissionsNotice & { dismiss: () => void; onShown?: () => void };
  onAction: <T,>(promise: Promise<Result<T>>) => Promise<T | undefined>;
  onError: (message: string) => void; onOpenLink: (projectId: string, target: string) => void;
}) {
  const area = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const terminals = project.terminals, agents = useInstalledAgents(project.kind === 'local');
  // A session without a terminal (the Claude API or Codex's app-server) has no pty to be "active" by: the native view stands where a terminal's would.
  // Only which splits show one is read from the native sessions (their ids, one line each), so their news renders the grid only when that changes.
  const nativeIds = useNativeValue(all => terminals.flatMap(terminal => !terminal.sessionId && nativeShown(all.get(terminal.id)) ? [terminal.id] : []).join('\n'));
  const natives = useMemo(() => new Set(nativeIds.split('\n')), [nativeIds]), isNative = (terminal: ProjectTerminal) => natives.has(terminal.id);
  const base = new Set(visibleTerminals(terminals, focused).map(terminal => terminal.id));
  const visible = terminals.filter(terminal => base.has(terminal.id) || !focused && (terminal.readingHistory || isNative(terminal)));
  const visibleIds = new Set(visible.map(terminal => terminal.id));
  const multiple = visible.length > 1;
  // The sub-agent view the owner opened beside a conversation (one per terminal) takes a cell of the same grid, only while the project is expanded;
  // a window too narrow for two columns puts it below the conversation.
  const openViews = useSplits(), views = focused ? terminals.flatMap(terminal => splitsOf(openViews, terminal.id)) : [];
  const cells = visible.length + views.length;
  const columns = Math.min(Math.max(1, Math.ceil(Math.sqrt(cells))), width < 600 ? 1 : width < 1150 ? 2 : 3);
  const rows = Math.max(1, Math.ceil(cells / columns));
  // A last row that is not full gives its unused cells to the last split, so the grid never shows an unfilled area (the grid colour) beside it.
  const spare = cells % columns ? columns - (cells % columns) : 0;
  const selected = terminalInUse(visible, activeId)?.id ?? null;
  // A small card's start takes a free pane that is not the owner's own terminal, else opens a split of its own (`split`).
  const launcherTerminal = terminals.find(terminal => !terminal.ownerShell && (!terminal.sessionId || terminal.status === 'exited')) ?? terminals[0];
  const runningCount = terminals.filter(terminal => terminal.sessionId && terminal.status !== 'exited' && terminal.status !== 'stopped').length;
  const openTerminal = (id: string) => { setActiveId(id); if (!focused) onExpand(); };
  // What the reading view offers when the CLI needs the command line: a terminal of the owner's own, as 新建终端并分屏 opens.
  const newTerminal = async () => { const id = await onAction(window.agentrix.addTerminal(project.id, true)); if (id) openTerminal(id); };
  const raw = useRawTerminals();
  useEffect(() => { terminals.forEach(syncReading); }, [terminals, raw]);
  // A window opened (or reloaded) onto a native session that runs asks once for it; terminals with a pty have none. Main's word on the session it
  // holds goes with it: a pane main holds none on (a restart that failed) is the conversation with its message box again, not the ended session.
  useEffect(() => { for (const terminal of terminals) if (!terminal.sessionId) ensureNativeSession(terminal.id, terminal.nativeRuntimeSessionId ?? null); }, [terminals]);
  useEffect(() => {
    const node = area.current; if (!node) return;
    const observer = new ResizeObserver(() => setWidth(node.clientWidth));
    observer.observe(node); return () => observer.disconnect();
  }, []);
  // The splits are dragged by their grip to another place, the way project cards are on the grid; each keeps its
  // terminal, and the order is saved for the project.
  const reorder = useReorder(multiple, project.id, terminals.map(terminal => terminal.id), ids => onAction(window.agentrix.reorderTerminals(project.id, ids)), TERMINAL_SPLITS);
  const records = new Map(terminals.map(terminal => [terminal.id, terminal]));
  const shown = reorder.order ? reorder.order.flatMap(id => records.get(id) ?? []) : terminals;
  return <div ref={area} className={`panel-terminal-area terminal-grid ${cells > 1 ? 'has-splits' : ''} ${multiple ? 'has-terminals' : ''} ${reorder.drag ? 'is-reordering' : ''}`} style={{ '--terminal-columns': columns, '--terminal-rows': rows } as CSSProperties}
    onPointerDown={reorder.onPointerDown} onClickCapture={reorder.onClickCapture}>
    {shown.map(terminal => {
      const native = isNative(terminal);
      if (!focused && !terminal.sessionId && !terminal.readingHistory && !native) return null;
      const stopped = terminal.status === 'stopped' || terminal.status === 'exited';
      const reading = !native && readingShown(terminal, raw);
      const name = `${project.name} ${terminal.title}`;
      return <div key={terminal.id} className={`terminal-slot ${reorder.drag?.id === terminal.id ? 'drag-placeholder' : ''}`} data-terminal-slot={terminal.id} style={{ display: visibleIds.has(terminal.id) ? undefined : 'none' }}>
      <LeadSync projectId={project.id} terminal={terminal} onError={onError} />
      <FolderTrust root={project.path} terminal={terminal} />
      <section className={`terminal-split ${selected === terminal.id ? 'is-active-terminal' : ''} ${reorder.drag?.id === terminal.id ? 'drag-source' : ''} ${reorder.drag?.targetId === terminal.id ? 'drop-target' : ''}`} data-terminal-id={terminal.id} data-session-id={terminal.sessionId || ''} data-codex-active={terminal.cliActive} aria-label={name} onPointerDownCapture={() => setActiveId(terminal.id)} onFocusCapture={() => setActiveId(terminal.id)}>
        {/* Only with several splits, and only while the pointer or the keyboard is in one: its drag grip (splits are reordered by it), restart and close, in its corner. */}
        {multiple && <div className="terminal-split-tools">
          <span className="terminal-split-grip" title={t('拖动调整顺序')} aria-hidden="true"><DotsSixVertical size={14} /></span>
          <button className="icon-button" title={t('重启此终端')} aria-label={t('重启 {name}', { name })}
            onClick={() => void onAction(window.agentrix.restartTerminal(terminal.id))}><ArrowCounterClockwise size={13} /></button>
          <button className="icon-button" title={t('关闭此终端')} aria-label={t('关闭 {name}', { name })} onClick={() => void onAction(window.agentrix.closeTerminal(terminal.id))}><X size={13} /></button>
        </div>}
        <WithHandoff terminal={terminal}>{handoff => <div className="terminal-split-body" data-reading={reading || native || !!terminal.agentStarting}>
          {reading && <ReadingView projectId={project.id} terminal={terminal} remote={project.kind === 'ssh'} visible={projectVisible && visibleIds.has(terminal.id)}
            autoFocus={projectVisible && focused && selected === terminal.id} active={selected === terminal.id} handoff={handoff}
            projectPath={project.path} onNewTerminal={() => void newTerminal()} onError={onError} onOpenLink={target => onOpenLink(project.id, target)} />}
          {/* A change of run mode on its way to a terminal card, and the note of a path that did not go as chosen; the native view draws its own line and question. */}
          <NativePathNote terminalId={terminal.id} terminalActive={!!terminal.sessionId} switchState={terminal.switchState}
            sessionId={terminal.nativeRuntimeSessionId ?? null} />
          {terminal.sessionId ? <TerminalPane id={terminal.id} sessionId={terminal.sessionId} agent={terminal.agent}
            agentActive={terminal.cliActive} agentStartedAt={terminal.agentStartedAt} installedVersion={terminal.agent ? agents?.[terminal.agent]?.version : null}
            queue={terminal.cliState?.queue ?? 0} fontSize={fontSize} focused={focused && selected === terminal.id && !reading && !terminal.agentStarting}
            onError={onError} onOpenLink={(_id, target) => onOpenLink(project.id, target)} remote={project.kind === 'ssh'} />
            : native ? <NativeSessionView terminalId={terminal.id} projectId={project.id} autoFocus={focused && selected === terminal.id} switchState={terminal.switchState} handoff={handoff} decision={terminal.awaitingDecision ?? null} onError={onError} onOpenLink={target => onOpenLink(project.id, target)} />
            : reading ? null
            // The owner's own terminal is only ever a terminal: with no shell yet it offers to open one, never the orchestrator's CLI.
            : terminal.ownerShell ? <div className="owner-terminal-start">
              <button type="button" className="text-button" onClick={() => void onAction(window.agentrix.startTerminal(terminal.id))}><TerminalIcon size={13} />{t('打开终端')}</button>
            </div>
            // No session yet: the conversation with its message box. The orchestrator seat's CLI starts here once this split is the one in use of an
            // expanded project, or with the owner's first message.
            : <LeadStart terminalId={terminal.id} projectId={project.id} kind={project.kind} agents={agents} armed={projectVisible && focused && selected === terminal.id}
              error={terminal.error} onAction={onAction} onNewTerminal={() => void newTerminal()} onError={onError} onOpenLink={target => onOpenLink(project.id, target)} />}
          {projectVisible && visibleIds.has(terminal.id) && roleNotice?.terminalId === terminal.id
            && <NativeToast text={roleNotice.message} onDismiss={roleNotice.dismiss} onShown={roleNotice.onShown} />}
        </div>}</WithHandoff>
        {multiple && stopped && terminal.sessionId && <button className="button secondary small terminal-split-restart" onClick={() => void onAction(window.agentrix.startTerminal(terminal.id))}>{t('重新启动')}</button>}
      </section></div>;
    })}
    {views.map((view, index) => <div key={`${view.terminalId}/${view.callId}`} className="subagent-slot" style={index === views.length - 1 && spare ? { gridColumn: `span ${spare + 1}` } : undefined}>
      {isBackgroundCall(view.callId)
        ? <BackgroundPane terminal={records.get(view.terminalId)} callId={view.callId} onClose={() => closeSplit(view.terminalId, view.callId)} />
        : <SubagentPane terminal={records.get(view.terminalId)} terminalId={view.terminalId}
          callId={view.callId} projectId={project.id} onClose={() => closeSplit(view.terminalId, view.callId)} onError={onError} onOpenLink={target => onOpenLink(project.id, target)} />}
    </div>)}
    {/* A small card starts nothing by itself: opening the app with many projects starts no CLI until the owner sends one a message. */}
    {!focused && !visible.length && <LeadStart key={launcherTerminal.id} terminalId={launcherTerminal.id} projectId={project.id} kind={project.kind} agents={agents} armed={false} split
      error={launcherTerminal.error} onAction={onAction} onNewTerminal={() => void newTerminal()} onError={onError}
      onOpenLink={target => onOpenLink(project.id, target)} runningCount={runningCount} onExpand={onExpand} />}
  </div>;
}
