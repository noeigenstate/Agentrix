// What of a project's tasks needs the owner: main's word on the runs that are stuck or wait for a confirmation, the questions, and how many tasks that makes.
import { useMemo } from 'react';
import { runIdOf } from '../agents/member-window.ts';
import { callSources, getSplits, projectCalls, type CallRow } from '../agents/subagent-splits.ts';
import { memberMark } from '../../shared/member-state.ts';
import type { Project } from '../../shared/types';
import { needsYou, withHeld, type HeldMark } from './work-list.ts';

export const activeCalls = ({ terminals }: Project) => projectCalls(callSources(terminals), getSplits(), Date.now()).groups.flatMap(group => group.rows);
/** Main's word on the runs that cannot go on by themselves, by run id. */
export function heldOf(active: readonly CallRow[]): ReadonlyMap<string, HeldMark> {
  const held = new Map<string, HeldMark>();
  for (const row of active) {
    const runId = runIdOf(row), mark = memberMark({ awaiting: !!row.item.awaiting, stuck: !!row.item.stuck });
    if (runId && (mark === 'awaiting' || mark === 'stuck')) held.set(runId, mark);
  }
  return held;
}
/** How many of a project's tasks need the owner, for the number on the tab; 0 with one lead. */
export function useNeeds(project: Project): number {
  return useMemo(() => {
    if (!project.work?.tasks.length) return 0;
    const held = heldOf(activeCalls(project));
    return needsYou(project.work.tasks.map(task => withHeld(task, held)));
  }, [project]);
}
/** The question a task waits with, as main lists it now. */
export async function questionOf(id: string | null) {
  const state = id ? await window.agentrix.getState().catch(() => null) : null;
  return state?.ok ? state.value.ownerQuestions.find(question => question.id === id) ?? null : null;
}
