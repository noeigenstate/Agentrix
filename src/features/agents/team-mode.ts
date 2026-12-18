// Whether a project runs a team (conductor mode), as main's routing says: read once per project for every Agent tab and again when the routing
// changes. No imports at run time, so plain Node loads it beside the sidebar's tests.
import type { SeatsInfo } from '../../shared/types';

type RoutingBridge = { routingSeats?(projectId: string | null, terminalId: string | null): Promise<SeatsInfo | null>; onRouting?(listener: () => void): () => void };

const modes = new Map<string, boolean>(), followed = new Map<string, number>(), asked = new Map<string, number>(), listeners = new Set<() => void>();
let stopRouting: (() => void) | null = null;
const bridge = (): RoutingBridge | undefined => typeof window === 'undefined' ? undefined : (window as { agentrix?: RoutingBridge }).agentrix;

function read(projectId: string) {
  const mine = (asked.get(projectId) ?? 0) + 1;
  asked.set(projectId, mine);
  void bridge()?.routingSeats?.(projectId, null).then(info => {
    const conductor = !!info?.conductor;
    if (!followed.has(projectId) || asked.get(projectId) !== mine || modes.get(projectId) === conductor) return;
    modes.set(projectId, conductor);
    listeners.forEach(listener => listener());
  }, () => {});
}

// Follows a project while a view shows it; returns the stop.
export function followTeamMode(projectId: string) {
  const api = bridge();
  if (!api?.routingSeats) return () => {};
  followed.set(projectId, (followed.get(projectId) ?? 0) + 1);
  stopRouting ??= api.onRouting?.(() => { for (const id of followed.keys()) read(id); }) ?? null;
  read(projectId);
  return () => {
    const count = (followed.get(projectId) ?? 1) - 1;
    if (count > 0) { followed.set(projectId, count); return; }
    followed.delete(projectId);
    if (!followed.size) { stopRouting?.(); stopRouting = null; }
  };
}

export const teamMode = (projectId: string) => modes.get(projectId) ?? false;
export function subscribeTeamMode(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
