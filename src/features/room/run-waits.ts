// What main's workspace says of the role runs that the room's own records do not hear of, by run id: which are held until the computer has room for them
// (ResourceWait, the call's `waitingFor`), which wait for the owner (`awaiting`) and which are stuck. Listened for only while a run at work is drawn; nothing is kept.
import type { ResourceWait, Workspace } from '../../shared/types';
import type { RunDoing } from './room-live';
import { sameValue, usePausableStore } from './useRoomLive';

// Each run the workspace has, null for one that waits for nothing, 'over' for one that ended badly while it was last seen held: it starts no more.
type Waits = Record<string, ResourceWait | 'over' | null>;
const DISPATCH = 'dispatch:', NONE: Waits = {};
/** Each run that has not ended; waiting: for the owner, which comes before its being stuck, as everywhere (src/shared/member-state.ts). */
type Doing = Readonly<Record<string, RunDoing>>;
const UNKNOWN: Doing = {};
let waits = NONE, doing = UNKNOWN, stop: (() => void) | null = null;
const listeners = new Set<() => void>();

const runsIn = ({ projects }: Workspace) => projects.flatMap(({ terminals }) => terminals.flatMap(({ agentUsage }) => agentUsage?.calls ?? [])
  .flatMap(call => call.items.flatMap(item => item.id.startsWith(DISPATCH) ? [{ ...item, runId: item.id.slice(DISPATCH.length) }] : [])));
function take(workspace: Workspace) {
  const runs = runsIn(workspace);
  // A wait said again keeps its object, so the line of its run is drawn for its own news alone.
  const held: Waits = Object.fromEntries(runs.map(({ runId, waitingFor, failure }) => {
    const before = waits[runId], now = waitingFor ?? (failure && before ? 'over' as const : null);
    return [runId, sameValue(before, now) ? before : now];
  }));
  const at: Doing = Object.fromEntries(runs.flatMap(({ runId, state, endedAt, failure, awaiting, stuck }) => state === 'done' || endedAt != null || failure ? []
    : [[runId, awaiting ? 'waiting' : stuck ? 'stuck' : 'running']]));
  const same = [sameValue(waits, held), sameValue(doing, at)];
  if (!same[0]) waits = held;
  if (!same[1]) doing = at;
  if (!same.every(Boolean)) listeners.forEach(listener => listener());
}
// The state as it is now is asked for once, since a push tells only of the next change; a push that came meanwhile is the newer word.
function listen() {
  const { onState, getState } = window.agentrix;
  let fresh = true;
  const off = onState?.(state => { fresh = false; take(state); });
  void getState?.().then(result => { if (fresh && result.ok) take(result.value); }, () => {});
  return () => { fresh = false; off?.(); waits = NONE; doing = UNKNOWN; };
}
export function subscribeWaits(listener: () => void) {
  listeners.add(listener);
  stop ??= listen();
  return () => { listeners.delete(listener); if (!listeners.size) { stop?.(); stop = null; } };
}

/** The same of every run the workspace has; empty while not live. */
export const useRunWaits = (live: boolean) => usePausableStore(subscribeWaits, () => waits, NONE, !live);

export const runsDoing = () => doing;
/** What every run that has not ended does now; empty until the workspace is read. */
export const useRunsDoing = (live: boolean) => usePausableStore(subscribeWaits, runsDoing, UNKNOWN, !live);
/** The same of one run, null for one the workspace does not have. */
export const useRunDoing = (runId: string, live: boolean) => usePausableStore(subscribeWaits, () => doing[runId] ?? null, null, !live, runId);

/** What this run waits for before it starts, null while it is not held. */
export function useRunWait(runId: string, live: boolean) {
  const wait = usePausableStore(subscribeWaits, () => waits[runId] ?? null, null, !live, runId);
  return wait === 'over' ? null : wait;
}
