import { lazy, Suspense, useEffect, useSyncExternalStore, type ReactNode } from 'react';
import type { Project } from '../../shared/types';
import { useActiveTerminal } from '../terminal/active-terminal';
import { terminalInUse } from '../terminal/terminal-visibility.ts';
import { CallsCard } from './AgentCalls';
import { MainModelGroup } from './MainModel';
import { callSources, countBackground, countRunning } from './subagent-splits.ts';
import { followTeamMode, subscribeTeamMode, teamMode } from './team-mode.ts';

// The member directory is drawn only in conductor mode, so it loads apart (its own chunk) the first time a project runs a team.
const TeamDirectory = lazy(() => import('./TeamDirectory').then(module => ({ default: module.TeamDirectory })));
const showRoomAlways = () => Promise.resolve(true);

// Conductor mode: the team's member directory (the group chat, every member, the folded lists and 团队与模型). A single model keeps the detailed
// Orchestrator block and its sub-agents by model. The lead follows the selected terminal; worker and background rows span the whole project.
// previewOpen and onShowRoom come from the app: whether a file preview covers the room, and closing it (with the unsaved-edits question).
export function AgentSidebar({ project, previewOpen = false, onShowRoom = showRoomAlways, children }: {
  project: Project; previewOpen?: boolean; onShowRoom?: () => Promise<boolean>;
  children: (agent: { panel: ReactNode; running: number; background: number }) => ReactNode;
}) {
  const terminals = project.terminals;
  const selected = terminalInUse(terminals, useActiveTerminal(project.id));
  useEffect(() => followTeamMode(project.id), [project.id]);
  const conductor = useSyncExternalStore(subscribeTeamMode, () => teamMode(project.id), () => false);
  const panel = conductor
    ? <Suspense fallback={null}><TeamDirectory project={project} lead={selected} previewOpen={previewOpen} onShowRoom={onShowRoom} /></Suspense>
    : <>
      <MainModelGroup terminal={selected} />
      <CallsCard calls={[]} terminalId={selected?.id ?? ''} terminals={terminals} />
    </>;
  return <>{children({ panel, running: countRunning(callSources(terminals)), background: countBackground(terminals) })}</>;
}
