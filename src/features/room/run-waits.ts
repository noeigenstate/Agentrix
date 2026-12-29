// The role runs held until the computer has room for them (ResourceWait), by run id, as main's workspace says it at the call's `waitingFor`: the room's
// own records tell a run's state only, and a wait neither ends nor changes one. Listened for only while a role's line at work is drawn; nothing is kept.
import type { ResourceWait, Workspace } from '../../shared/types';
import { sameValue, usePausableStore } from './useRoomLive';

// Each run the workspace has, null for one that waits for nothing, 'over' for one that ended badly while it was last seen held: it starts no more.
type Waits = Record<string, ResourceWait | 'over' | null>;
const DISPATCH = 'dispatch:', NONE: Waits = {};
let waits = NONE, stop: (() => void) | null = null;
const listeners = new Set<() => void>();

const heldIn = ({ projects }: Workspace): Waits => Object.fromEntries(projects.flatMap(({ terminals }) => terminals.flatMap(({ agentUsage }) => agentUsage?.calls ?? [])
  .flatMap(call => call.items.flatMap(({ id, waitingFor, failure }) => {
    const runId = id.slice(DISPATCH.length);
    return id.startsWith(DISPATCH) ? [[runId, waitingFor ?? (failure && waits[runId] ? 'over' as const : null)] as const] : [];
  }))));
function take(workspace: Workspace) {
  const next = heldIn(workspace);
  if (sameValue(waits, next)) return;
  waits = next;
  listeners.forEach(listener => listener());
}
// The state as it is now is asked for once, since a push tells only of the next change; a push that came meanwhile is the newer word.
function listen() {
  const { onState, getState } = window.agentrix;
  let fresh = true;
  const off = onState?.(state => { fresh = false; take(state); });
  void getState?.().then(result => { if (fresh && result.ok) take(result.value); }, () => {});
  return () => { fresh = false; off?.(); waits = NONE; };
}
export function subscribeWaits(listener: () => void) {
  listeners.add(listener);
  stop ??= listen();
  return () => { listeners.delete(listener); if (!listeners.size) { stop?.(); stop = null; } };
}

/** The same of every run the workspace has; empty while not live. */
export const useRunWaits = (live: boolean) => usePausableStore(subscribeWaits, () => waits, NONE, !live);

/** What this run waits for before it starts, null while it is not held. */
export function useRunWait(runId: string, live: boolean) {
  const wait = usePausableStore(subscribeWaits, () => waits[runId] ?? null, null, !live, runId);
  return wait === 'over' ? null : wait;
}
