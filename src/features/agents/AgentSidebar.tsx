import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { Project } from '../../shared/types';
import { useActiveTerminal } from '../terminal/active-terminal';
import { leadInUse } from '../terminal/terminal-visibility.ts';
import { CallsCard } from './AgentCalls';
import { MainModelGroup } from './MainModel';
import { callSources, countRunning, onOpenCall } from './subagent-splits.ts';
import { followTeamMode, subscribeTeamMode, teamMode } from './team-mode.ts';
import { memberSeat, roomMention } from './team-directory.ts';
import { MEMBER_WINDOW, runIdOf, type MemberWindowRequest } from './member-window.ts';
import { t } from '../../shared/i18n';

// The member directory is drawn only in conductor mode, so it loads apart (its own chunk) the first time a project runs a team; the member
// window (with the worker's terminal) the first time one opens.
const TeamDirectory = lazy(() => import('./TeamDirectory').then(module => ({ default: module.TeamDirectory })));
const MemberWindow = lazy(() => import('./MemberWindow').then(module => ({ default: module.MemberWindow })));
const showRoomAlways = () => Promise.resolve(true);

// The member window, asked for by the directory or the conversation (openMemberWindow) for the projects this host answers (ids, one per line).
// It lives beside the tab rather than in it, so it opens while the bar is folded or shows the files. Closed, it holds nothing: no read, no clock.
// calls: the expanded project, whose called model's row (the model list, the narrow window's chip) asks for its member by the call, answered for its
// terminals (one per line); the overview has none.
function useMemberWindow(projectIds: string, calls: { projectId: string; terminalIds: string } | null = null) {
  const [request, setRequest] = useState<(MemberWindowRequest & { serial: number }) | null>(null);
  const callProject = calls?.projectId ?? null, callTerminals = calls?.terminalIds ?? '';
  useEffect(() => {
    let serial = 0;
    const show = (detail: MemberWindowRequest) => {
      const trigger = detail.trigger ?? (typeof document === 'undefined' ? null : document.activeElement as HTMLElement | null);
      setRequest({ ...detail, trigger, serial: ++serial });
    };
    const projects = new Set(projectIds.split('\n')), mine = new Set(callTerminals.split('\n'));
    const listen = (event: Event) => {
      const detail = (event as CustomEvent<MemberWindowRequest>).detail;
      if (detail?.seat && projects.has(detail.projectId)) show(detail);
    };
    const stopCalls = callProject === null ? () => {} : onOpenCall(({ row, info, trigger }) => {
      if (mine.has(row.terminalId)) show({ projectId: callProject, seat: memberSeat(row, info, t), runId: runIdOf(row), trigger });
    });
    window.addEventListener(MEMBER_WINDOW, listen);
    return () => { window.removeEventListener(MEMBER_WINDOW, listen); stopCalls(); setRequest(null); };
  }, [projectIds, callProject, callTerminals]);
  const close = (refocus: boolean) => {
    if (refocus && request?.trigger?.isConnected !== false) request?.trigger?.focus?.();
    setRequest(null);
  };
  return { request, close };
}

// Conductor mode: the team's member directory (every member, the folded lists and 团队与模型). A single model keeps the detailed
// Orchestrator block and its sub-agents by model. The lead follows the selected lead pane (the owner's split shell, focused, is not one: the
// lead card, 主模型 and the member window keep the lead pane picked before it); worker rows span the whole project.
// previewOpen and onShowRoom come from the app: whether a file preview covers the room, and closing it (with the unsaved-edits question).
export function AgentSidebar({ project, previewOpen = false, onShowRoom = showRoomAlways, children }: {
  project: Project; previewOpen?: boolean; onShowRoom?: () => Promise<boolean>;
  children: (agent: { panel: ReactNode; running: number }) => ReactNode;
}) {
  const terminals = project.terminals;
  const lastLead = useRef<string | null>(null);
  const selected = leadInUse(terminals, useActiveTerminal(project.id), lastLead.current);
  if (selected && !selected.ownerShell) lastLead.current = selected.id;
  useEffect(() => followTeamMode(project.id), [project.id]);
  const conductor = useSyncExternalStore(subscribeTeamMode, () => teamMode(project.id), () => false);
  const { request, close } = useMemberWindow(project.id, { projectId: project.id, terminalIds: terminals.map(terminal => terminal.id).join('\n') });
  // @ from the window: the room comes back first (an open preview asks about unsaved edits), then the composer gets the member.
  const mention = (seat: string) => void (async () => { close(false); if (previewOpen && !await onShowRoom()) return; roomMention({ projectId: project.id, action: 'add', seat }); })();
  const panel = conductor
    ? <Suspense fallback={null}><TeamDirectory project={project} lead={selected} previewOpen={previewOpen} onShowRoom={onShowRoom} /></Suspense>
    : <>
      <MainModelGroup terminal={selected} />
      <CallsCard calls={[]} terminalId={selected?.id ?? ''} terminals={terminals} />
    </>;
  return <>
    {children({ panel, running: countRunning(callSources(terminals)) })}
    {request && <Suspense fallback={null}>
      <MemberWindow key={request.serial} project={project} lead={selected} request={request} onClose={close} onMention={mention} />
    </Suspense>}
  </>;
}

// The overview has no Agent tab (no project is expanded), so a small card's run line or role name asks for its member's window here: it opens over
// the overview for that card's project, which stays folded, and focus goes back to the button that asked when it closes. @ goes to the card's composer.
export function OverviewMemberWindow({ projects }: { projects: readonly Project[] }) {
  const { request, close } = useMemberWindow(projects.map(project => project.id).join('\n'));
  const project = request ? projects.find(item => item.id === request.projectId) : undefined;
  return request && project ? <Suspense fallback={null}><CardMemberWindow key={request.serial} project={project} request={request} onClose={close} /></Suspense> : null;
}

function CardMemberWindow({ project, request, onClose }: { project: Project; request: MemberWindowRequest; onClose: (refocus: boolean) => void }) {
  const lead = leadInUse(project.terminals, useActiveTerminal(project.id));
  const mention = (seat: string) => { onClose(false); roomMention({ projectId: project.id, action: 'add', seat }); };
  return <MemberWindow project={project} lead={lead} request={request} onClose={onClose} onMention={mention} />;
}
