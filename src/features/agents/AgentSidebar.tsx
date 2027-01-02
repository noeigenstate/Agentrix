import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import type { Project, ProjectTerminal } from '../../shared/types';
import { useActiveTerminal } from '../terminal/active-terminal';
import { leadInUse } from '../terminal/terminal-visibility.ts';
import { CallsCard } from './AgentCalls';
import { MainModelGroup } from './MainModel';
import { callSources, countRunning, onOpenCall } from './subagent-splits.ts';
import { followTeamMode, subscribeTeamMode, teamMode } from './team-mode.ts';
import { memberSeat, roomMention } from './team-directory.ts';
import { MEMBER_WINDOW, runIdOf, type MemberWindowRequest } from './member-window.ts';
import { currentLanguage, t } from '../../shared/i18n';
import { HeldWork } from '../manager-work/HeldWork';
import { useNeeds } from '../manager-work/needs.ts';
import { positionPanes } from '../../../electron/shared/positions.mjs';

// With two positions the members are the Engineering Manager's, so its pane is their window's lead, and the owner addresses none of them by an @.
function memberLead(project: Project, selected: ProjectTerminal | undefined) {
  const panes = positionPanes(project);
  return { split: !!panes, lead: panes ? project.terminals.find(terminal => terminal.id === panes.manager) : selected };
}

// Code that loads apart (its own chunk), ahead of its first use in an idle moment. React holds back what a lazy component shows for some 300 ms after its
// fallback, also when the code is in, so what is loaded is mounted itself; a view keeps the one it mounted with.
function ahead<P extends object>(read: () => Promise<ComponentType<P>>) {
  let ready: ComponentType<P> | null = null;
  const load = () => read().then(component => { ready = component; return { default: component }; });
  const Lazy = lazy(load) as unknown as ComponentType<P>;
  return { load, now: () => ready ?? Lazy };
}
// The member directory is drawn only in conductor mode, the member window (with the worker's terminal) only when one opens.
const teamDirectory = ahead(() => import('./TeamDirectory').then(module => module.TeamDirectory));
// The manager and its tasks stand in the directory's place where the lead is two positions.
const managerWork = ahead(() => import('../manager-work/ManagerWork').then(module => module.ManagerWorkPanel));
const managerFoot = ahead(() => import('../manager-work/ManagerWork').then(module => module.ManagerFoot));
const memberWindow = ahead(() => import('./MemberWindow').then(module => module.MemberWindow));
function useCodeAhead() {
  useEffect(() => {
    if (typeof requestIdleCallback !== 'function') return;
    const idle = requestIdleCallback(() => { for (const { load } of [teamDirectory, managerWork, managerFoot, memberWindow]) load().catch(() => {}); });
    return () => cancelIdleCallback(idle);
  }, []);
}
const showRoomAlways = () => Promise.resolve(true);

// The member window, asked for by the directory or the conversation (openMemberWindow) for the projects this host answers (ids, one per line).
// It lives beside the tab rather than in it, so it opens while the bar is folded or shows the files. Closed, it holds nothing: no read, no clock.
// calls: the expanded project, whose called model's row (the model list, the narrow window's chip) asks for its member by the call, answered for its
// terminals (one per line); the overview has none.
function useMemberWindow(projectIds: string, calls: { projectId: string; terminalIds: string } | null = null) {
  const [request, setRequest] = useState<(MemberWindowRequest & { serial: number; Window: ReturnType<typeof memberWindow.now> }) | null>(null);
  const serial = useRef(0);
  useCodeAhead();
  const callProject = calls?.projectId ?? null, callTerminals = calls?.terminalIds ?? '';
  useEffect(() => {
    const show = (detail: MemberWindowRequest) => {
      const trigger = detail.trigger ?? (typeof document === 'undefined' ? null : document.activeElement as HTMLElement | null);
      setRequest({ ...detail, trigger, serial: ++serial.current, Window: memberWindow.now() });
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
    return () => { window.removeEventListener(MEMBER_WINDOW, listen); stopCalls(); };
  }, [projectIds, callProject, callTerminals]);
  // It goes with its own project only: a terminal or another project that comes or goes leaves it open.
  useEffect(() => setRequest(open => open && projectIds.split('\n').includes(open.projectId) ? open : null), [projectIds]);
  const close = (refocus: boolean) => {
    const opener = request?.trigger;
    // A card or row that has gone as the right column opened or closed leaves the focus to that column's button.
    if (refocus) (opener?.isConnected === false ? document.querySelector<HTMLElement>('.titlebar .activity-toggle') : opener)?.focus?.();
    setRequest(null);
  };
  return { request, close };
}

// Conductor mode: the team's member directory (every member, the folded lists and 团队与模型); with two positions the manager's tasks, counted by those that need
// the owner, and the manager itself under every tab (foot). A single model keeps the detailed
// Orchestrator block and its sub-agents by model. The lead follows the selected lead pane (the owner's split shell, focused, is not one: the
// lead card, 主模型 and the member window keep the lead pane picked before it); worker rows span the whole project.
// previewOpen and onShowRoom come from the app: whether a file preview covers the room, and closing it (with the unsaved-edits question). So does columnOpen:
// the right column is on screen and lists the team, which the directory then leaves to it.
export function AgentSidebar({ project, previewOpen = false, columnOpen = false, onShowRoom = showRoomAlways, children }: {
  project: Project; previewOpen?: boolean; columnOpen?: boolean; onShowRoom?: () => Promise<boolean>;
  children: (agent: { panel: ReactNode; running: number; foot: ReactNode }) => ReactNode;
}) {
  const terminals = project.terminals;
  const lastLead = useRef<string | null>(null);
  const selected = leadInUse(terminals, useActiveTerminal(project.id) ?? positionPanes(project)?.researcher ?? null, lastLead.current), members = memberLead(project, selected);
  if (selected && !selected.ownerShell) lastLead.current = selected.id;
  useEffect(() => followTeamMode(project.id), [project.id]);
  const conductor = useSyncExternalStore(subscribeTeamMode, () => teamMode(project.id), () => false);
  const { request, close } = useMemberWindow(project.id, { projectId: project.id, terminalIds: terminals.map(terminal => terminal.id).join('\n') });
  // @ from the window: the room comes back first (an open preview asks about unsaved edits), then the composer gets the member.
  const mention = (seat: string) => void (async () => { close(false); if (previewOpen && !await onShowRoom()) return; roomMention({ projectId: project.id, action: 'add', seat }); })();
  const directory = useRef<ReturnType<typeof teamDirectory.now> | null>(null);
  if (conductor && !members.split) directory.current ??= teamDirectory.now();
  const work = useRef<ReturnType<typeof managerWork.now> | null>(null), under = useRef<ReturnType<typeof managerFoot.now> | null>(null), needs = useNeeds(project);
  if (members.split) { work.current ??= managerWork.now(); under.current ??= managerFoot.now(); }
  const Directory = directory.current, Work = work.current, Foot = under.current;
  const panel = members.split && Work ? <Suspense fallback={null}><Work project={project} language={currentLanguage()} onShowRoom={onShowRoom} /></Suspense>
    : conductor && Directory
    ? <Suspense fallback={null}><Directory project={project} lead={selected} previewOpen={previewOpen} columnOpen={columnOpen} onShowRoom={onShowRoom} /></Suspense>
    : <>
      <HeldWork project={project} />
      <MainModelGroup terminal={selected} />
      <CallsCard calls={[]} terminalId={selected?.id ?? ''} terminals={terminals} />
    </>;
  const foot = members.split && Foot ? <Suspense fallback={null}><Foot project={project} language={currentLanguage()} onShowRoom={onShowRoom} /></Suspense> : null;
  return <>
    {children({ panel, foot, running: members.split ? needs : countRunning(callSources(terminals)) })}
    {request && <Suspense fallback={null}>
      <request.Window key={request.serial} project={project} lead={members.lead} request={request} onClose={close} onMention={members.split ? undefined : mention} />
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

function CardMemberWindow({ project, request, onClose }: {
  project: Project; request: NonNullable<ReturnType<typeof useMemberWindow>['request']>; onClose: (refocus: boolean) => void;
}) {
  const { lead, split } = memberLead(project, leadInUse(project.terminals, useActiveTerminal(project.id)));
  const mention = (seat: string) => { onClose(false); roomMention({ projectId: project.id, action: 'add', seat }); };
  return <request.Window project={project} lead={lead} request={request} onClose={onClose} onMention={split ? undefined : mention} />;
}
